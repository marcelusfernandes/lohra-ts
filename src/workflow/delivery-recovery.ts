import { isDeepStrictEqual } from "node:util";
import type { Usage } from "../pricing/types.js";
import type { Ownership } from "../state/workflow-repository.js";
import type { DurableRunView } from "./durable-view.js";
import type { OwnershipStore } from "./service.js";
import type { FlowDeps } from "./flow-strategies.js";
import { digest, isRecord, MAX_PAUSE_BYTES } from "./resume-identity-json.js";
import { rebind, sealReceipt, type SealedReceipt } from "./delivery-receipts.js";
import type { WorkflowSpec } from "./types.js";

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
}
export interface RecoveryRecord {
  readonly entries: readonly State[];
  readonly checksum: string;
}
function record(rows: readonly SealedReceipt[], entries: readonly State[]): RecoveryRecord {
  return Object.freeze({
    entries: Object.freeze(entries),
    checksum: digest("childRecovery", [rows, entries]),
  });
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
    if (!phase) return null;
    entries.push(Object.freeze({ node: row.node, phase, cost: state.cost }));
  }
  const proof = record(rows, entries);
  return proof.checksum === value.checksum ? proof : null;
}

function declared(meta: unknown): boolean {
  return isRecord(meta) && isRecord(meta.contracts) && Object.hasOwn(meta.contracts, "children");
}

// O plano foi lido antes de adquirir a posse. Uma segunda retomada pode ter
// concluído nesse intervalo. Não substituir a linha mais recente pelo plano antigo.
export function childResumeRefusal(
  spec: WorkflowSpec,
  prior: DurableRunView | null,
  current: () => DurableRunView | null,
): string | null {
  if (!prior || (!declared(prior.spec?.meta) && !declared(spec.meta))) return null;
  if (!declared(spec.meta) || prior.status === "cancelled")
    return "child delivery cancelled or contract removed";
  return isDeepStrictEqual(prior, current()) ? null : "child delivery changed before acquisition";
}

export function cancelledPayload(view: DurableRunView): string | null {
  if (!declared(view.spec?.meta)) return null;
  return JSON.stringify({
    child_receipts: view.child_receipts,
    child_recovery: view.child_recovery,
    pivots: view.pivots,
  });
}

export function deliveryRecovery(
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
  private readonly previous: readonly SealedReceipt[];
  private snapshot: () => readonly SealedReceipt[];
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
      rows.map(({ node }) => this.states.get(node) ?? { node, phase: "pending", cost: "unknown" }),
    );
  }
  state(node: string): ChildPhase {
    return this.states.get(node)?.phase ?? "pending";
  }
  update(node: string, phase: ChildPhase, cost?: State["cost"]): void {
    this.states.set(
      node,
      Object.freeze({ node, phase, cost: cost ?? this.states.get(node)?.cost ?? "unknown" }),
    );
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
      const ok = this.store.repository.putRunSpend(
        runId,
        budget.tokenBudget,
        budget.tokensIn + (pending?.inputTokens ?? 0),
        budget.tokensOut + (pending?.outputTokens ?? 0),
        0,
        0,
        0,
        owner,
      );
      if (!ok || !this.persist()) throw new Error("child delivery ownership");
    };
    try {
      this.store.database.transaction(save).immediate();
    } catch {
      throw new Error("child delivery commit refused");
    }
  }
}
