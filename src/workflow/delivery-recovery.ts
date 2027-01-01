import { isDeepStrictEqual } from "node:util";
import { usage, combineUsage } from "../pricing/usage.js";
import type { Budget } from "./budget.js";
import type { Usage } from "../pricing/types.js";
import type { Ownership } from "../state/workflow-repository.js";
import type { DurableRunView } from "./durable-view.js";
import type { OwnershipStore } from "./service.js";
import type { FlowDeps } from "./flow-strategies.js";
import { digest, isRecord, MAX_PAUSE_BYTES } from "./resume-identity-json.js";
import {
  childIdentity,
  sameObligation,
  rebind,
  sealReceipt,
  type SealedReceipt,
} from "./delivery-receipts.js";
import type { ChildRuntime } from "./runtime.js";
import type { JsonRecord, WorkflowSpec } from "./types.js";

// A entrega só é validada pela releitura. A confirmação abaixo apenas torna
// a resposta e seu custo recuperáveis antes de devolvê-los ao motor.
const phases = [
  "pending",
  "started",
  "confirmed",
  "collected",
  "uncertain",
  "cancelled",
  "failed",
] as const;
export type ChildPhase = (typeof phases)[number];
interface State {
  readonly node: string;
  readonly phase: ChildPhase;
  readonly cost: "measured" | "unknown";
  readonly usage: Usage | null;
}
export interface RecoveryRecord {
  readonly entries: readonly State[];
  readonly spent: Usage;
  readonly checksum: string;
}
function record(
  rows: readonly SealedReceipt[],
  entries: readonly State[],
  spent: Usage,
): RecoveryRecord {
  return Object.freeze({
    entries: Object.freeze(entries),
    spent,
    checksum: digest("childRecovery", [rows, entries, spent]),
  });
}

function counters(raw: unknown): Usage | null {
  if (!isRecord(raw)) return null;
  const values = Object.keys(usage());
  if (
    !values.every((k) => typeof raw[k] === "number" && Number.isSafeInteger(raw[k]) && raw[k] >= 0)
  )
    return null;
  return usage(raw);
}

// Nunca projetar campos arbitrários do banco no diagnóstico público.
export function readRecovery(
  value: unknown,
  rows: readonly SealedReceipt[],
): RecoveryRecord | null {
  if (
    !isRecord(value) ||
    !Array.isArray(value.entries) ||
    value.entries.length !== rows.length ||
    !rows.length
  )
    return null;
  const entries: State[] = [];
  for (const [i, row] of rows.entries()) {
    const state: unknown = value.entries[i];
    if (
      !isRecord(state) ||
      state.node !== row.node ||
      (state.cost !== "unknown" && state.cost !== "measured")
    )
      return null;
    const phase = phases.find((p) => p === state.phase);
    const known = counters(state.usage);
    if (!phase || (state.usage !== null && !known)) return null;
    entries.push(Object.freeze({ node: row.node, phase, cost: state.cost, usage: known }));
  }
  const spent = counters(value.spent);
  if (!spent) return null;
  const proof = record(rows, entries, spent);
  return proof.checksum === value.checksum ? proof : null;
}

export function childSeed(
  seed: Readonly<{ tokensIn: number; tokensOut: number }>,
  prior: DurableRunView | null,
) {
  const spent = prior?.child_recovery?.spent;
  return spent && spent.inputTokens + spent.outputTokens > seed.tokensIn + seed.tokensOut
    ? { tokensIn: spent.inputTokens, tokensOut: spent.outputTokens }
    : seed;
}

function declared(meta: unknown): boolean {
  return isRecord(meta) && isRecord(meta.contracts) && Object.hasOwn(meta.contracts, "children");
}

interface Resume {
  readonly runtime: ChildRuntime;
  readonly home: string;
  readonly args: JsonRecord;
  readonly spent: Readonly<{ tokensIn: number; tokensOut: number }>;
}

// Conferir apenas o vínculo dos recibos antes da primeira escrita do novo
// segmento. Mesmo uma recusa posterior poderia apagar a tentativa original.
function compatible(spec: WorkflowSpec, prior: DurableRunView, context: Resume): boolean {
  const rows = prior.child_receipts;
  const contracts = spec.meta.contracts;
  const session = context.runtime.deliverySession;
  if (!session || !rows?.length || prior.child_recovery === null || !isRecord(contracts))
    return false;
  const children = contracts.children;
  if (!Array.isArray(children) || children.length !== rows.length) return false;
  const identity = childIdentity(spec, context.args, session, context.home, prior.run_id);
  return rows.every((row) => {
    const item: unknown = children.find((c: unknown) => isRecord(c) && c.node === row.node);
    const producer = spec.node(row.node);
    if (!isRecord(item) || typeof item.path !== "string" || producer?.type !== "agent")
      return false;
    return sameObligation(row, {
      ...identity(producer, item.path),
      required: item.required,
      verify: item.verify,
    });
  });
}

export function refusal(
  spec: WorkflowSpec,
  prior: DurableRunView | null,
  current: () => DurableRunView | null,
  context: Resume,
) {
  if (!prior) return declared(spec.meta) ? "missing child delivery run" : null;
  if (!declared(prior.spec?.meta) && !declared(spec.meta)) return null;
  if (!declared(spec.meta) || prior.status === "cancelled")
    return "child delivery cancelled or contract removed";
  try {
    // A leitura anterior à posse pode ter sido ultrapassada por outra retomada.
    if (!isDeepStrictEqual(prior, current())) return "child delivery changed before acquisition";
    if (compatible(spec, prior, context)) return null;
  } catch {
    return "invalid child delivery record";
  }
  return Object.freeze({
    error: "child delivery obligation changed or unproven",
    delivery_status: "failed",
    tokens_spent_total: context.spent.tokensIn + context.spent.tokensOut,
  });
}

export function cancelledPayload(view: DurableRunView): string | null {
  if (!declared(view.spec?.meta)) return null;
  return JSON.stringify({
    child_receipts: view.child_receipts,
    child_recovery: view.child_recovery,
    pivots: view.pivots,
  });
}

export function open(
  spec: WorkflowSpec,
  prior: DurableRunView | null,
  segment: string,
  store: OwnershipStore,
  ownership: () => Ownership | null,
  persist: () => boolean,
): DeliveryRecovery | undefined {
  if (!declared(spec.meta)) return undefined;
  return new DeliveryRecovery(prior, segment, store, ownership, persist);
}

export class DeliveryRecovery {
  private readonly states = new Map<string, State>();
  private base: Usage;
  private spent: Usage;
  private readonly previous: readonly SealedReceipt[];
  private snapshot: () => readonly SealedReceipt[];
  stopped = false;
  readonly invalid: boolean;
  readonly resuming: boolean;

  constructor(
    prior: DurableRunView | null,
    segment: string,
    private readonly store: OwnershipStore,
    private readonly ownership: () => Ownership | null,
    private readonly persist: () => boolean,
  ) {
    this.resuming = prior !== null;
    const split = prior ? store.repository.cacheCostSplit(prior.run_id) : null;
    this.base =
      prior?.child_recovery?.spent ??
      usage({
        cacheReadTokens: split?.cacheRead ?? 0,
        cacheWriteTokens: split?.cacheWrite ?? 0,
        reasoningTokens: split?.reasoning ?? 0,
      });
    this.spent = this.base;
    this.previous = (prior?.child_receipts ?? []).map((row) =>
      sealReceipt(rebind(row, digest("segmentId", segment))),
    );
    this.snapshot = () => this.previous;
    this.invalid = this.resuming && (!this.previous.length || prior?.child_recovery === null);
    for (const row of this.previous) {
      const old = prior?.child_recovery?.entries.find((e) => e.node === row.node);
      // Recibos v1 anteriores à recuperação podem ser relidos. A ausência
      // da confirmação não permite inferir que a operação nunca começou.
      const phase = old?.phase ?? (row.response ? "collected" : "uncertain");
      this.states.set(row.node, {
        node: row.node,
        phase: phase === "started" ? "uncertain" : phase,
        usage: old?.usage ?? null,
        cost: old?.cost ?? (row.cost === "measured" ? "measured" : "unknown"),
      });
    }
  }

  bind(snapshot: () => readonly SealedReceipt[]): void {
    this.snapshot = snapshot;
  }
  get proof(): RecoveryRecord {
    const rows = this.snapshot();
    return record(
      rows,
      rows.map(
        ({ node }) =>
          this.states.get(node) ?? { node, phase: this.state(node), cost: "unknown", usage: null },
      ),
      this.spent,
    );
  }
  measure(node: string) {
    return this.states.get(node);
  }

  state(node: string): ChildPhase {
    return this.states.get(node)?.phase ?? (this.resuming ? "uncertain" : "pending");
  }
  update(
    node: string,
    phase: ChildPhase,
    cost?: State["cost"],
    measured: Usage | null = this.states.get(node)?.usage ?? null,
  ): void {
    this.states.set(
      node,
      Object.freeze({
        node,
        phase,
        cost: cost ?? this.states.get(node)?.cost ?? "unknown",
        usage: measured,
      }),
    );
  }

  held(runId: string): boolean {
    const owner = this.ownership();
    return (
      !!owner &&
      !!this.store.database
        .prepare(
          `SELECT 1 FROM workflow_run_fence JOIN workflow_run_locks USING(run_id)
     WHERE run_id=? AND fence=? AND holder=? AND expires_at>?`,
        )
        .get(runId, owner.fence, owner.holder, owner.now)
    );
  }

  // O cache comum tolera linhas históricas. Uma confirmação precisa da célula
  // completa do próprio nó e do mesmo resultado. O custo pode também estar
  // no comprovante, mas medições contraditórias invalidam a origem.
  cached(deps: FlowDeps, node: string, cell: string) {
    const { runId } = deps;
    return this.store.database.transaction(() => {
      // Esta leitura de preparo não é um segundo replay na auditoria.
      const raw = this.store.database
        .prepare(
          "SELECT output_json FROM workflow_node_cache WHERE run_id=? AND content_hash=? AND node_id=? AND status='complete'",
        )
        .pluck()
        .get(runId, cell, node);
      if (typeof raw !== "string" || !this.held(runId)) return null;
      const cached = this.store.repository.getCacheCost(runId, cell);
      const known = this.states.get(node)?.usage;
      if (
        known &&
        cached &&
        (known.inputTokens !== cached.tokensIn ||
          known.outputTokens !== cached.tokensOut ||
          known.cacheReadTokens !== cached.cacheRead ||
          known.cacheWriteTokens !== cached.cacheWrite ||
          known.reasoningTokens !== cached.reasoning)
      )
        return null;
      return { output: JSON.parse(raw) as unknown };
    })();
  }

  // Só a contabilização de uma folha nova avança a base. A correção de
  // schema atualiza o mesmo acumulado enquanto o motor ainda espera.
  debit(next: Usage): void {
    this.base = combineUsage(this.base, next) ?? this.base;
    this.spent = this.base;
  }

  spend(runId: string, budget: Budget, owner: Ownership, pending?: Usage): boolean {
    const all = combineUsage(this.base, pending ?? null) ?? this.base;
    const total = usage({
      ...all,
      inputTokens: Math.max(this.spent.inputTokens, budget.tokensIn + (pending?.inputTokens ?? 0)),
      outputTokens: Math.max(
        this.spent.outputTokens,
        budget.tokensOut + (pending?.outputTokens ?? 0),
      ),
    });
    const ok = this.store.repository.putRunSpend(
      runId,
      budget.tokenBudget,
      total.inputTokens,
      total.outputTokens,
      total.cacheReadTokens,
      total.cacheWriteTokens,
      total.reasoningTokens,
      owner,
    );
    if (ok) this.spent = total;
    return ok;
  }

  payload(base: string | null): string {
    const prior: unknown = base === null ? {} : JSON.parse(base);
    const rows = this.snapshot();
    const result = JSON.stringify({
      ...(isRecord(prior) ? prior : {}),
      child_receipts: rows,
      child_recovery: this.invalid ? null : this.proof,
    });
    if (Buffer.byteLength(result) > MAX_PAUSE_BYTES)
      throw new Error("child delivery record too large");
    return result;
  }

  // Um único commit sob o fence desta aquisição. Na correção de schema
  // o coletor informa o acumulado do filho antes do débito pelo motor.
  // Por isso somamos à base viva, nunca ao valor já gravado no SQLite.
  commit(deps: FlowDeps, pending?: Usage, cache?: () => boolean): void {
    const { budget, runId } = deps;
    const save = () => {
      const owner = this.ownership();
      if (!owner || cache?.() === false) throw new Error("child delivery storage");
      const ok = this.spend(runId, budget, owner, pending);
      if (!ok || !this.persist()) throw new Error("child delivery ownership");
    };
    const before = this.spent;
    try {
      this.store.database.transaction(save).immediate();
    } catch {
      this.spent = before;
      this.stopped = true;
      throw new Error("child delivery commit refused");
    }
  }
}
