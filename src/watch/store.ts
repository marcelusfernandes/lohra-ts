import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { stringifyJsonPreservingNumbers } from "../serialization/json-numbers.js";
import { LockRepository, type FenceToken } from "../state/locks.js";
import { safeInteger } from "../state/values.js";
import { ActivityId, projectionOrigin, type PublicActivity } from "./activity.js";

interface Retention {
  readonly maxItems: number;
  readonly maxAgeMs: number;
  readonly maxBytes: number;
}

export interface ActivityStoreOptions {
  readonly profile: ActivityId<"profile">;
  readonly history?: Partial<Retention>;
  readonly state?: Partial<Retention>;
  readonly now?: () => number;
  readonly leaseMs?: number;
}

export type ActivityFault =
  "projection" | "profile" | "origin" | "ownership" | "sequence" | "capacity" | "storage" | "clock";
export class ActivityStoreError extends Error {
  public constructor(public readonly reason: ActivityFault) {
    super("activity: " + reason);
  }
}

export class ActivityStoreBusyError extends ActivityStoreError {
  public constructor() {
    super("storage");
  }
}

function writeFault(error: unknown): ActivityStoreError {
  if (error instanceof ActivityStoreError) return error;
  if (error instanceof Database.SqliteError && /^SQLITE_BUSY(?:_|$)/u.test(error.code))
    return new ActivityStoreBusyError();
  return new ActivityStoreError("storage");
}

export const MAX_BATCH = 64;
export const LEASE_MS = 15_000;
const HISTORY = { maxItems: 4096, maxAgeMs: 900_000, maxBytes: 2_097_152 };
const STATE = { maxItems: 512, maxAgeMs: 3_600_000, maxBytes: 524_288 };

function positive(n: number, ceiling: number): number {
  if (!Number.isSafeInteger(n) || n < 1 || n > ceiling) throw new ActivityStoreError("capacity");
  return n;
}
function retention(defaults: Retention, requested: Partial<Retention> | undefined): Retention {
  const { maxItems, maxAgeMs, maxBytes } = { ...defaults, ...requested };
  return {
    maxItems: positive(maxItems, defaults.maxItems * 2),
    maxAgeMs: positive(maxAgeMs, 86_400_000),
    maxBytes: positive(maxBytes, defaults.maxBytes * 2),
  };
}

// Uma sessão reinicia com outra referência. Depois do descarte das tabelas
// uma projeção ainda viva não pode inaugurar a mesma origem de novo.
const claimed = new WeakSet<object>();

interface Owner {
  readonly origin: string;
  readonly fence: FenceToken;
}

/** Uma instância por origem. A conexão é do chamador. O caminho opcional que
 * recebe emissões da conversa usa uma conexão exclusiva sem espera (#1319). */
export class ActivityStore {
  readonly #locks: LockRepository;
  readonly #holder = randomUUID();
  readonly #profile: string;
  readonly #now: () => number;
  readonly #history: Retention;
  readonly #state: Retention;
  readonly #leaseMs: number;
  #owner: Owner | undefined;
  #closed = false;

  public constructor(
    private readonly db: Database.Database,
    options: ActivityStoreOptions,
  ) {
    const profile = ActivityId.read(options.profile, "profile");
    if (!profile) throw new ActivityStoreError("profile");
    this.#profile = profile;
    this.#locks = new LockRepository(db);
    this.#now = options.now ?? Date.now;
    this.#history = retention(HISTORY, options.history);
    this.#state = retention(STATE, options.state);
    this.#leaseMs = positive(options.leaseMs ?? LEASE_MS, Math.min(300_000, this.#state.maxAgeMs));
  }

  public append(batch: readonly PublicActivity[]): { accepted: number; position: number } {
    if (batch.length === 0 || batch.length > MAX_BATCH) throw new ActivityStoreError("capacity");
    // Fixar referências antes da transação. Uma segunda leitura de um getter
    // do lote não pode trocar o objeto já verificado.
    const events: PublicActivity[] = [];
    for (let i = 0; i < batch.length && i < MAX_BATCH; i++) {
      const event: PublicActivity | undefined = batch[i];
      if (!event || !projectionOrigin(event) || !event.origin || event.seq === undefined)
        throw new ActivityStoreError("projection");
      if (event.subject !== "observation" && event.profile !== this.#profile)
        throw new ActivityStoreError("profile");
      events.push(event);
    }
    const token = events[0] && projectionOrigin(events[0]);
    if (!token) throw new ActivityStoreError("projection");
    if (!this.#owner && claimed.has(token)) throw new ActivityStoreError("ownership");
    const result = this.commit(events);
    claimed.add(token);
    return result;
  }

  /** O escritor só chama após rejeitar a fila e descarregar o lote aceito. */
  public recordQueueGap(rejected: PublicActivity): void {
    const token = projectionOrigin(rejected);
    if (!token || rejected.subject === "observation") throw new ActivityStoreError("projection");
    if (rejected.profile !== this.#profile) throw new ActivityStoreError("profile");
    if (!this.#owner && claimed.has(token)) throw new ActivityStoreError("ownership");
    this.commit([], rejected);
    claimed.add(token);
  }

  public heartbeat(): void {
    if (!this.#owner) throw new ActivityStoreError("ownership");
    this.commit([]);
  }

  public close(): void {
    const owner = this.#owner;
    if (owner && !this.#closed) {
      try {
        // Tome a trava de escrita antes de chamar a liberação que também
        // devolve false quando a chave já pertence a outro fence.
        this.db
          .transaction(() => {
            const key = "watch:" + owner.origin;
            const released = this.#locks.releaseRunLeaseAtFence(key, this.#holder, owner.fence);
            if (!released && this.owned(owner, this.time()))
              throw new ActivityStoreError("storage");
          })
          .immediate();
      } catch (error) {
        throw writeFault(error);
      }
    }
    this.#closed = true;
  }

  private time(): number {
    const value = this.#now();
    if (!Number.isSafeInteger(value) || value < 0 || value > 8_640_000_000_000_000)
      throw new ActivityStoreError("clock");
    return value;
  }

  private owned(owner: Owner, now: number): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM activity_origins o
      JOIN workflow_run_fence f ON f.run_id='watch:'||o.origin AND f.fence=o.fence
      JOIN workflow_run_locks l ON l.run_id=f.run_id AND l.holder=o.holder
      WHERE o.origin=? AND o.profile=? AND o.fence=? AND o.holder=? AND o.seen_ms<=?
        AND o.expires_ms>? AND round(l.expires_at*1000)>?`,
        )
        .get(owner.origin, this.#profile, owner.fence, this.#holder, now, now, now) !== undefined
    );
  }

  private leaseSeconds(now: number): number {
    // Calcular o vencimento em milissegundos inteiros antes da conversão.
    // Somar 2,027 s e 0,1 s diretamente adia a troca além de 2,127 s.
    return (now + this.#leaseMs) / 1000 - now / 1000;
  }

  private acquire(origin: string, now: number): Owner {
    if (this.db.prepare("SELECT 1 FROM activity_origins WHERE origin=?").get(origin))
      throw new ActivityStoreError("ownership");
    const fence = this.#locks.acquireRunLease(
      "watch:" + origin,
      this.#holder,
      now / 1000,
      this.leaseSeconds(now),
    );
    if (fence === null) throw new ActivityStoreError("ownership");
    this.db
      .prepare(
        `INSERT INTO activity_origins(origin,profile,fence,holder,seq,seen_ms,expires_ms)
      VALUES(?,?,?,?,-1,?,?)`,
      )
      .run(origin, this.#profile, fence, this.#holder, now, now + this.#state.maxAgeMs);
    return { origin, fence };
  }

  private commit(
    events: readonly PublicActivity[],
    rejected?: { readonly origin: string; readonly seq: number },
  ): { accepted: number; position: number } {
    if (this.#closed || this.db.inTransaction) throw new ActivityStoreError("ownership");
    try {
      const result = this.db
        .transaction(() => {
          const now = this.time();
          const origin = this.#owner?.origin ?? events[0]?.origin ?? rejected?.origin;
          if (!origin || (rejected && rejected.origin !== origin))
            throw new ActivityStoreError("origin");
          const owner = this.#owner ?? this.acquire(origin, now);
          if (!this.owned(owner, now)) throw new ActivityStoreError("ownership");
          const start = this.db
            .prepare(`SELECT seq,position FROM activity_origins,activity_clock WHERE origin=?`)
            .get(origin) as { seq: bigint; position: bigint };
          let seq = safeInteger(start.seq, "seq");
          const previous = safeInteger(start.position, "position");
          let position = previous;
          for (const event of events) {
            if (event.origin !== origin || event.seq === undefined)
              throw new ActivityStoreError("origin");
            const payload = stringifyJsonPreservingNumbers(event);
            if (event.seq <= seq) {
              const replay = this.db
                .prepare(
                  `SELECT 1 FROM activity_events
                  WHERE origin=? AND seq=? AND payload=? AND expires_ms>? AND gap_reason IS NULL`,
                )
                .get(origin, event.seq, payload, now);
              if (replay) continue;
            }
            if (event.seq !== seq + 1) throw new ActivityStoreError("sequence");
            seq = event.seq;
            position = safeInteger(position + 1, "position");
            this.write(event, payload, now, position);
          }
          if (rejected) {
            // A recusa pode chegar após o produtor abandonar microtarefas ainda
            // não entregues. Use a primeira posição livre da origem sob posse.
            if (rejected.seq <= seq) throw new ActivityStoreError("sequence");
            seq = safeInteger(seq + 1, "seq");
            position = safeInteger(position + 1, "position");
            const gap = {
              version: 1,
              origin,
              seq,
              occurredAtMs: now,
              subject: "observation",
              phase: "gap",
            } as const;
            this.write(gap, stringifyJsonPreservingNumbers(gap), now, position, "capacity");
          }
          const saved = this.db
            .prepare("UPDATE activity_origins SET seen_ms=?,expires_ms=?,seq=? WHERE origin=?")
            .run(now, now + this.#state.maxAgeMs, seq, origin);
          if (saved.changes !== 1) throw new ActivityStoreError("storage");
          this.db
            .prepare("UPDATE activity_state SET expires_ms=? WHERE origin=? AND ended=0")
            .run(now + this.#state.maxAgeMs, origin);
          this.compact(origin, now, position);
          const end = this.time();
          if (
            !this.owned(owner, end) ||
            !this.#locks.renewRunLease(
              "watch:" + origin,
              this.#holder,
              now / 1000,
              this.leaseSeconds(now),
            ) ||
            !this.owned(owner, this.time())
          )
            throw new ActivityStoreError("ownership");
          return { owner, accepted: position - previous, position };
        })
        .immediate();
      // Só publicar a posse local depois do COMMIT, inclusive no primeiro lote.
      this.#owner = result.owner;
      return { accepted: result.accepted, position: result.position };
    } catch (error) {
      throw writeFault(error);
    }
  }

  private write(
    event: PublicActivity,
    payload: string,
    now: number,
    position: number,
    gapReason: "capacity" | null = null,
  ): void {
    const session = event.subject === "observation" ? null : event.session;
    const inserted = this.db
      .prepare(
        `INSERT INTO activity_events(position,origin,seq,session,expires_ms,payload,gap_reason)
      VALUES(?,?,?,?,?,?,?)`,
      )
      .run(
        position,
        event.origin,
        event.seq,
        session,
        now + this.#history.maxAgeMs,
        payload,
        gapReason,
      );
    if (inserted.changes !== 1) throw new ActivityStoreError("storage");
    if (event.subject === "observation") return;
    const action =
      event.subject === "task" ? "task:" + event.attemptId : event.subject + ":" + event.call;
    const ended = ["completed", "failed", "cancelled", "refused"].includes(event.phase);
    const state = this.db
      .prepare(
        `INSERT INTO activity_state
      (origin,session,action,position,started_ms,ended,expires_ms,payload) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(origin,session,action) DO UPDATE SET position=excluded.position,
      started_ms=coalesce(activity_state.started_ms,excluded.started_ms), ended=excluded.ended,
      expires_ms=excluded.expires_ms, payload=excluded.payload`,
      )
      .run(
        event.origin,
        event.session,
        action,
        position,
        event.phase === "started" ? event.occurredAtMs : null,
        Number(ended),
        now + this.#state.maxAgeMs,
        payload,
      );
    if (state.changes !== 1) throw new ActivityStoreError("storage");
  }

  private compactOrigins(origin: string, now: number): void {
    // O sinal da ação e a posse da chave têm prazos independentes. Um
    // sucessor pode conservar a chave depois que a ação já saiu do estado.
    // Reservar primeiro as vagas das posses vivas, mesmo com outro fence.
    const seconds = now / 1000;
    const others = this.db
      .prepare(
        `SELECT o.origin,o.expires_ms,l.expires_at,l.holder,f.fence
           FROM activity_origins o
           LEFT JOIN workflow_run_locks l ON l.run_id='watch:'||o.origin
           LEFT JOIN workflow_run_fence f ON f.run_id='watch:'||o.origin
          WHERE o.origin<>?
          ORDER BY coalesce(l.expires_at>?,0) DESC,o.seen_ms DESC,o.rowid DESC
          LIMIT ?`,
      )
      .all(origin, seconds, STATE.maxItems * 2 + 1) as {
      origin: string;
      expires_ms: bigint;
      expires_at: number | null;
      holder: string | null;
      fence: bigint | null;
    }[];
    if (others.length > STATE.maxItems * 2) throw new ActivityStoreError("storage");

    let remaining = this.#state.maxItems - 1;
    for (const row of others) {
      const live = row.expires_at !== null && row.expires_at > seconds;
      if (live && remaining === 0) throw new ActivityStoreError("capacity");
      if (remaining > 0 && (live || row.expires_ms > now)) {
        remaining--;
        continue;
      }
      // Dentro do mesmo BEGIN IMMEDIATE, descartar só pela posse atual.
      // Uma liberação explícita deixa o fence, mas já não tem holder.
      const key = "watch:" + row.origin;
      if (
        row.fence === null ||
        (row.holder !== null &&
          !this.#locks.releaseRunLeaseAtFence(key, row.holder, safeInteger(row.fence, "fence")))
      )
        throw new ActivityStoreError("storage");
      const removedFence = this.db
        .prepare(
          `DELETE FROM workflow_run_fence WHERE run_id=? AND fence=?
           AND NOT EXISTS (SELECT 1 FROM workflow_run_locks WHERE run_id=?)`,
        )
        .run(key, row.fence, key);
      if (
        removedFence.changes !== 1 ||
        this.db.prepare("DELETE FROM activity_origins WHERE origin=?").run(row.origin).changes !== 1
      )
        throw new ActivityStoreError("storage");
    }
  }

  private compact(origin: string, now: number, position: number): void {
    this.compactOrigins(origin, now);

    // Manter só um sufixo contíguo. Um único limite sinaliza a lacuna.
    const discarded = this.db
      .prepare(
        `SELECT coalesce(max(position),0) FROM (
      SELECT position,expires_ms,row_number() OVER w AS ordinal,sum(bytes) OVER w AS total
      FROM activity_events WINDOW w AS (ORDER BY position DESC)
      ) WHERE expires_ms<=? OR ordinal>? OR total>?`,
      )
      .pluck()
      .get(now, this.#history.maxItems, this.#history.maxBytes) as bigint;
    this.db.prepare("DELETE FROM activity_events WHERE position<=?").run(discarded);

    const stale = this.db
      .prepare(
        `DELETE FROM activity_state WHERE expires_ms<=?
        OR origin NOT IN (SELECT origin FROM activity_origins)`,
      )
      .run(now).changes;
    const excess = this.db
      .prepare(
        `DELETE FROM activity_state WHERE rowid IN (
      SELECT id FROM (SELECT rowid AS id,row_number() OVER w AS ordinal,sum(bytes) OVER w AS total
        FROM activity_state WINDOW w AS (ORDER BY ended,position DESC))
      WHERE ordinal>? OR total>?)`,
      )
      .run(this.#state.maxItems, this.#state.maxBytes).changes;
    const updated = this.db
      .prepare(
        `UPDATE activity_clock SET position=?,dropped=max(dropped,?),
      state_dropped=state_dropped+? WHERE singleton=1`,
      )
      .run(position, discarded, stale + excess);
    if (updated.changes !== 1) throw new ActivityStoreError("storage");
  }
}
