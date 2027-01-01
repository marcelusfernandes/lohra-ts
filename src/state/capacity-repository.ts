import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";

import { MAX_PROFILE_CAPACITY, resolveProfileCapacity } from "../config/profile-capacity.js";
import {
  MAX_CAPACITY_QUEUE,
  validCapacityId,
  reconcileCapacity,
  selectCapacity,
  type CapacityRequest,
  type CapacityRotation,
  type CapacitySlot,
  type CapacitySnapshot,
} from "../orchestration/capacity-policy.js";
import {
  canRecover,
  inspectExecution,
  receiptHash,
  type CapacityReceipt,
  type CapacityRecovery,
  type CapacityScope,
  type CapacityExecution,
} from "./capacity-recovery.js";

export type CapacityAction = Pick<CapacityRequest, "id" | "origin" | "kind">;
export interface CapacityTicket extends CapacityAction {
  readonly generation: number;
  readonly tag: string;
}

export type CapacityStatus = CapacityRow["phase"];

export interface CapacityOptions {
  readonly now?: () => number;
  readonly ttlMs?: number;
  readonly priorityOrigins?: () => readonly string[];
}

function digest(id: string): string {
  if (!validCapacityId(id)) throw new Error("CAPACITY_STATE_INVALID");
  return createHash("sha256").update(id).digest("hex");
}

function ticket(action: CapacityAction, generation: number, tag: string): CapacityTicket {
  const { id, origin, kind } = action;
  return Object.freeze({ id, origin, kind, generation, tag });
}

/** Uma instância por produtor. A conexão pertence ao chamador. O contrato
 * pressupõe que o host, e nunca o modelo, atesta os ids, a elegibilidade,
 * as prioridades e o término físico antes de complete. */
export class CapacityRepository {
  readonly #holder = randomUUID();
  #renewalFault = false;
  private readonly limit: number | null;
  private readonly clock: () => number;
  private readonly ttl: number;
  private readonly priorities: () => readonly string[];

  public constructor(
    private readonly database: Database.Database,
    configured: unknown,
    options: CapacityOptions = {},
  ) {
    this.clock = options.now ?? Date.now;
    this.ttl = options.ttlMs ?? 30_000;
    this.priorities = options.priorityOrigins ?? (() => []);
    if (!Number.isSafeInteger(this.ttl) || this.ttl < 1) throw new Error("CAPACITY_TIME_INVALID");
    this.limit = agreeCapacity(database, configured);
  }

  public close(): boolean {
    throw new Error("not implemented: close");
  }

  private transact<T>(work: (state: CapacityState) => T): T {
    const limit = this.limit;
    if (limit === null) throw new Error("CAPACITY_DISABLED");
    return immediate(this.database, () => {
      const list = this.priorities();
      if (!Array.isArray(list) || list.length > MAX_CAPACITY_QUEUE)
        throw new Error("CAPACITY_STATE_INVALID");
      const priorities = list.map(digest);
      // Ler depois de adquirir o lock. O tempo bloqueado no SQLite também conta.
      const now = this.clock();
      if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + this.ttl)) {
        throw new Error("CAPACITY_TIME_INVALID");
      }
      const state = new CapacityState(this.database, limit, now, priorities);
      const result = work(state);
      state.save();
      return result;
    });
  }

  public enqueue(input: CapacityAction | CapacityTicket, scope?: CapacityScope): CapacityTicket {
    const { id, origin, kind } = input;
    if (this.#renewalFault) throw new Error("CAPACITY_RENEWAL_FAILED");
    if (
      scope !== undefined &&
      (!["process", "external"].includes(scope) || (scope === "process" && kind !== "tool"))
    ) {
      throw new Error("CAPACITY_SCOPE_INVALID");
    }
    const action = { id, origin, kind };
    const key = digest(id);
    const session = digest(origin);
    if (!["tool", "http"].includes(kind)) throw new Error("CAPACITY_STATE_INVALID");
    return this.transact((state) => {
      const row = state.find(key);
      const replay = "generation" in input || "tag" in input;
      const requestedScope = scope ?? (replay ? row?.executor_scope : "external");
      if (row && requestedScope !== row.executor_scope) throw new Error("CAPACITY_CONFLICT");
      if (replay) {
        if (!row || !this.owns(row, input)) throw new Error("CAPACITY_CONFLICT");
        return ticket(action, row.generation, row.tag);
      }
      if (row) {
        if (row.holder !== this.#holder || row.origin !== session || row.kind !== kind) {
          throw new Error("CAPACITY_CONFLICT");
        }
        return ticket(action, row.generation, row.tag);
      }
      if (state.clockRegressed) throw new Error("CAPACITY_TIME_INVALID");
      const tag = randomUUID();
      const generation = state.add({
        id: key,
        origin: session,
        kind,
        tag,
        holder: this.#holder,
        owner_pid: process.pid,
        executor_scope: scope ?? "external",
        expires_ms: state.now + this.ttl,
      });
      return ticket(action, generation, tag);
    });
  }

  private owns(row: CapacityRow, t: CapacityTicket): boolean {
    return (
      row.holder === this.#holder &&
      row.generation === t.generation &&
      row.tag === t.tag &&
      row.id === digest(t.id) &&
      row.origin === digest(t.origin) &&
      row.kind === t.kind
    );
  }

  private transition(
    t: CapacityTicket,
    work: (state: CapacityState, row: CapacityRow, live: boolean) => boolean,
  ): boolean {
    return this.transact((state) => {
      const row = state.find(digest(t.id));
      if (!row || !this.owns(row, t)) return false;
      return work(
        state,
        row,
        !this.#renewalFault &&
          !state.clockRegressed &&
          row.uncertainty === null &&
          state.now < row.expires_ms,
      );
    });
  }

  public reserve(t: CapacityTicket): boolean {
    return this.transition(
      t,
      (state, row, live) => live && row.phase === "queued" && state.reserve(row),
    );
  }

  /** Forma curta para o titular que confirma pessoalmente o término. */
  public start(t: CapacityTicket): boolean {
    return this.begin(t) !== null;
  }

  /** O primeiro commit entrega ao host o único segredo desta tentativa.
   * Só o supervisor confiável pode publicá-lo após o último efeito. */
  public begin(t: CapacityTicket): CapacityReceipt | null {
    const receipt = Object.freeze({ generation: t.generation, tag: t.tag, secret: randomUUID() });
    const started = this.transition(
      t,
      (state, row, live) =>
        live &&
        row.phase === "reserved" &&
        state.change(row, "active", { receipt_hash: receiptHash(receipt) }),
    );
    return started ? receipt : null;
  }

  public recovery(): readonly CapacityRecovery[] {
    return this.transact((state) => state.recovery());
  }

  public recover(ref: CapacityRecovery, receipt?: CapacityReceipt): boolean {
    return this.transact((state) => state.recover(ref, receipt));
  }

  public renew(t: CapacityTicket): boolean {
    return this.extend(t, false);
  }

  /** Uma espera concorrente nunca recebe autoridade sobre uma reserva entregue. */
  public renewQueued(t: CapacityTicket): boolean {
    return this.extend(t, true);
  }

  private extend(t: CapacityTicket, queuedOnly: boolean): boolean {
    try {
      return this.transition(t, (state, row, live) => {
        if (queuedOnly && row.phase !== "queued") return false;
        if (row.phase === "uncertain" || row.uncertainty !== null) return false;
        if (!live || row.renewals >= 120) {
          state.change(row, row.phase === "active" ? "uncertain" : row.phase, {
            uncertainty: "renewal-failed",
          });
          return false;
        }
        return state.change(row, row.phase, {
          expires_ms: state.now + this.ttl,
          renewals: row.renewals + 1,
        });
      });
    } catch (error) {
      // A transação pode não ter gravado nada. Esta instância perde o
      // direito a novas admissões, mas ainda pode baixar suas inscrições.
      this.#renewalFault = true;
      throw error;
    }
  }

  public cancelQueued(t: CapacityTicket): boolean {
    return this.transition(t, (state, row) => row.phase === "queued" && state.change(row, null));
  }

  public cancel(t: CapacityTicket): boolean {
    return this.transition(
      t,
      (state, row) =>
        (row.phase === "queued" || row.phase === "reserved") && state.change(row, null),
    );
  }

  public complete(t: CapacityTicket): boolean {
    return this.transition(
      t,
      (state, row) =>
        (row.phase === "active" || row.phase === "uncertain") && state.change(row, null),
    );
  }

  public uncertain(t: CapacityTicket): boolean {
    return this.transition(
      t,
      (state, row) =>
        (row.phase === "active" || row.phase === "uncertain") &&
        row.uncertainty !== "cleanup-unconfirmed" &&
        state.change(row, "uncertain", { uncertainty: "cleanup-unconfirmed" }),
    );
  }

  public status(t: CapacityTicket): CapacityStatus | null {
    return this.transact((state) => {
      const row = state.find(digest(t.id));
      return row && this.owns(row, t) ? row.phase : null;
    });
  }
}

interface Profile {
  readonly ceiling: number | null;
  readonly generation: number;
  readonly observed_ms: number;
  readonly normal: string;
  readonly priority: string;
  readonly streak: number;
}

interface CapacityRow extends CapacityExecution {
  readonly id: string;
  readonly origin: string;
  readonly kind: CapacityRequest["kind"];
  readonly expires_ms: number;
}

type CapacityUpdate = Partial<
  Pick<CapacityRow, "expires_ms" | "renewals" | "receipt_hash" | "uncertainty">
>;

function check(valid: boolean): asserts valid {
  if (!valid) throw new Error("CAPACITY_STATE_INVALID");
}

function readProfile(db: Database.Database, configured: unknown): Profile | undefined {
  const profile = db
    .prepare("SELECT * FROM capacity_profile WHERE singleton=1")
    .safeIntegers(false)
    .get() as Profile | undefined;
  resolveProfileCapacity(configured, profile?.ceiling);
  return profile;
}

/** Um savepoint dentro de uma transação do chamador ainda poderia sofrer rollback
 * depois de o chamador ter recebido a autorização de início. */
function immediate<T>(db: Database.Database, work: () => T): T {
  if (db.inTransaction) throw new Error("CAPACITY_TRANSACTION");
  return db.transaction(work).immediate();
}

function agreeCapacity(db: Database.Database, configured: unknown): number | null {
  const limit = resolveProfileCapacity(configured);
  return immediate(db, () => {
    if (readProfile(db, configured) === undefined) {
      check(!db.prepare("SELECT 1 FROM capacity_operations LIMIT 1").get());
      check(
        db.prepare("INSERT INTO capacity_profile(singleton,ceiling) VALUES (1,?)").run(limit)
          .changes === 1,
      );
    }
    return limit;
  });
}

function origins(value: string): readonly string[] {
  check(value.length <= 65 * MAX_CAPACITY_QUEUE);
  return value === "" ? [] : value.split(",");
}

/** Estado privado de uma única transação IMMEDIATE. Nenhuma decisão sobrevive
 * a rollback. O esquema STRICT limita todos os inteiros à faixa segura. */
class CapacityState {
  public readonly now: number;
  public readonly clockRegressed: boolean;
  private readonly profile: Profile;
  private readonly snapshot: CapacitySnapshot;
  private readonly rows: readonly CapacityRow[];
  private rotation: CapacityRotation;
  private generation: number;

  public constructor(
    private readonly db: Database.Database,
    limit: number,
    now: number,
    private readonly priorities: readonly string[],
  ) {
    const profile = readProfile(db, limit);
    check(profile !== undefined);
    this.profile = profile;
    this.generation = profile.generation;
    this.clockRegressed = now < profile.observed_ms;
    this.now = Math.max(profile.observed_ms, now);
    this.db
      .prepare(
        "UPDATE capacity_operations SET phase='uncertain', uncertainty='expired' WHERE phase='active' AND expires_ms <= ?",
      )
      .run(this.now);
    const rows = db
      .prepare("SELECT * FROM capacity_operations LIMIT ?")
      .safeIntegers(false)
      .all(MAX_CAPACITY_QUEUE + MAX_PROFILE_CAPACITY + 1) as CapacityRow[];
    this.rows = rows;
    const queue: CapacityRequest[] = [];
    const occupied: CapacitySlot[] = [];
    for (const { id, origin, kind, generation, phase, expires_ms, uncertainty } of rows) {
      check(generation <= this.generation);
      if (phase === "queued")
        queue.push({
          id,
          origin,
          kind,
          sequence: generation,
          eligible: uncertainty === null && expires_ms > this.now,
        });
      else occupied.push({ id, state: phase });
    }
    this.snapshot = { limit, queue, occupied };
    this.rotation = reconcileCapacity(
      {
        ...this.snapshot,
        rotation: {
          normal: origins(profile.normal),
          priority: origins(profile.priority),
          streak: profile.streak,
        },
      },
      priorities,
    );
  }

  public find(id: string): CapacityRow | undefined {
    return this.rows.find((row) => row.id === id);
  }

  private recordUncertainty(row: CapacityRow, ref: CapacityRecovery): CapacityRecovery {
    if (ref.reason === "receipt-required" && row.phase === "active") {
      this.change(row, "uncertain", { uncertainty: "owner-gone" });
      return Object.freeze({ ...ref, phase: "uncertain", cause: "owner-gone" });
    }
    return ref;
  }

  public recovery(): readonly CapacityRecovery[] {
    return this.rows.map((row) => this.recordUncertainty(row, inspectExecution(row)));
  }

  public recover(ref: CapacityRecovery, receipt?: CapacityReceipt): boolean {
    const row = this.rows.find((item) => item.generation === ref.generation);
    if (!row) return false;
    // Consulte a linha original para que o DELETE use a mesma fase da
    // leitura, inclusive quando o dono caiu antes do vencimento.
    const current = inspectExecution(row);
    if (canRecover(current, ref, row.receipt_hash, receipt)) return this.change(row, null);
    this.recordUncertainty(row, current);
    return false;
  }

  public add(
    row: Omit<CapacityRow, "generation" | "phase" | "renewals" | "receipt_hash" | "uncertainty">,
  ): number {
    if (this.snapshot.queue.length >= MAX_CAPACITY_QUEUE) throw new Error("CAPACITY_QUEUE_FULL");
    if (this.generation === Number.MAX_SAFE_INTEGER)
      throw new Error("CAPACITY_GENERATION_EXHAUSTED");
    const generation = this.generation + 1;
    check(
      this.db
        .prepare(
          `INSERT INTO capacity_operations
      (id, origin, kind, holder, tag, generation, phase, expires_ms, owner_pid, executor_scope)
      VALUES (@id,@origin,@kind,@holder,@tag,@generation,'queued',@expires_ms,@owner_pid,@executor_scope)`,
        )
        .run({ ...row, generation }).changes === 1,
    );
    this.generation = generation;
    this.reconcile([...this.snapshot.queue, { ...row, sequence: generation, eligible: true }]);
    return generation;
  }

  private reconcile(queue: readonly CapacityRequest[]): void {
    this.rotation = reconcileCapacity(
      { ...this.snapshot, queue, rotation: this.rotation },
      this.priorities,
    );
  }

  public reserve(row: CapacityRow): boolean {
    const decision = selectCapacity({ ...this.snapshot, rotation: this.rotation }, this.priorities);
    if (decision.selected !== row.id) return false;
    this.rotation = decision.rotation;
    return this.change(row, "reserved");
  }

  public change(
    row: CapacityRow,
    phase: CapacityRow["phase"] | null,
    update: CapacityUpdate = {},
  ): boolean {
    const where =
      " WHERE id=@id AND holder=@holder AND generation=@generation AND phase=@phase AND tag=@tag";
    const result =
      phase === null
        ? this.db.prepare("DELETE FROM capacity_operations" + where).run(row)
        : this.db
            .prepare(
              `UPDATE capacity_operations SET phase=@next, expires_ms=@expires_ms,
              renewals=@renewals, receipt_hash=@receipt_hash, uncertainty=@uncertainty` + where,
            )
            .run({ ...row, ...update, next: phase });
    check(result.changes === 1);
    if (row.phase === "queued" && (phase !== "queued" || update.uncertainty)) {
      this.reconcile(this.snapshot.queue.filter((item) => item.id !== row.id));
    }
    return true;
  }

  public save(): void {
    const { normal, priority, streak } = this.rotation;
    check(
      this.db
        .prepare(
          `UPDATE capacity_profile
      SET generation=?, observed_ms=?, normal=?, priority=?, streak=?
      WHERE singleton=1 AND generation=? AND ceiling=?`,
        )
        .run(
          this.generation,
          this.now,
          normal.join(","),
          priority.join(","),
          streak,
          this.profile.generation,
          this.profile.ceiling,
        ).changes === 1,
    );
  }
}
