import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { addUsageToResult } from "./accounting.js";
import type { CacheLookup } from "./cache.js";
import { FanoutRejected } from "./budget.js";
import { type PreparedDeliveryChecks, verifyDeliveryChecks } from "./delivery-checks.js";
import {
  MAX_CHILDREN,
  rebind,
  safeId,
  sealReceipt,
  type ChildReceipt,
  type SealedReceipt,
} from "./delivery-receipts.js";
import { currentVersion, distinctDestinations } from "./delivery-write.js";
import type { DeliveryRecovery } from "./delivery-recovery.js";
import { parseAndValidate } from "./output-validation.js";
import { nonEmpty, resultUsage, stoppedByControl } from "./engine-utils.js";
import type { FlowDeps } from "./flow-strategies.js";
import { digest, isRecord, readDecision } from "./resume-identity-json.js";
import type { CausalContext, ChildResult, DeliveryRequest, LeafToolDispatch } from "./runtime.js";
import type { WorkflowSpec } from "./types.js";

type Fields = Readonly<Record<string, unknown>>;
type File = Readonly<{ node: string; path: string }>;
export interface ChildDeliveryContext {
  readonly recovery?: DeliveryRecovery | undefined;
  readonly session: string | undefined;
  readonly home: string;
  readonly policy: LeafToolDispatch;
  readonly prior: readonly SealedReceipt[];
}

function admitted(context: ChildDeliveryContext, path: string): boolean {
  return (
    context.policy("write_file", { path }) === "ok" &&
    context.policy("read_file", { path }) === "ok"
  );
}

interface Entry {
  readonly file: File;
  readonly checks: PreparedDeliveryChecks;
  readonly schema: Fields | null;
  readonly context: ChildDeliveryContext;
  receipt: ChildReceipt;
  nonce?: string;
  uncertain?: boolean;
}

export function prepareChildren(
  raw: unknown,
  context: ChildDeliveryContext | undefined,
  deps: FlowDeps,
  spec: WorkflowSpec,
  args: Fields,
  checks: PreparedDeliveryChecks | null,
): ChildDeliveries | null {
  if (
    !context?.session ||
    deps.nodeScope.length ||
    !deps.runtime.callTool ||
    !Array.isArray(raw) ||
    !raw.length ||
    raw.length > MAX_CHILDREN
  )
    return null;
  const entries = new Map<string, Entry>();
  const paths: string[] = [];
  const scope = {
    session: digest("sessionId", context.session),
    profile: digest("profile", resolve(context.home)),
    run: digest("runId", deps.runId),
    segment: digest("segmentId", deps.causal("delivery", "").segmentId),
    material: digest("material", args),
    criterion: digest("criterion", spec.meta.contracts),
  };
  for (const item of raw) {
    if (!isRecord(item) || Object.keys(item).length !== 4) return null;
    const { node, path, required, verify } = item;
    if (
      !safeId(node) ||
      entries.has(node) ||
      typeof path !== "string" ||
      path.length > 512 ||
      // A conversão para UTF-8 trocaria um substituto isolado por U+FFFD.
      /\p{Surrogate}/u.test(path) ||
      typeof required !== "boolean" ||
      (verify !== "text" && verify !== "checks")
    )
      return null;
    const producer = spec.node(node);
    const own = checks?.filter((rule) => rule.node === node) ?? [];
    if (
      producer?.type !== "agent" ||
      producer.fields.tool_less === true ||
      (verify === "checks" && (!own.length || !deps.schemaOf(producer)))
    )
      return null;
    if (!admitted(context, path)) return null;
    paths.push(path);
    entries.set(node, {
      context,
      file: { node, path },
      checks: own,
      schema: deps.schemaOf(producer),
      receipt: {
        ...scope,
        version: 1,
        node,
        required,
        verify,
        objective: digest("obligation", [spec.name, producer.fields]),
        destination: digest("destination", resolve(path)),
        source_segment: scope.segment,
        sub_id: null,
        attempt: 1,
        turn: 1,
        cost: "unknown",
        status: "missing",
        cell: null,
        response: null,
        physical: null,
        sha256: null,
      },
    });
  }
  if (![...entries.values()].some((e) => e.receipt.required)) return null;
  const allowed = (path: string) => !stoppedByControl(deps.control) && admitted(context, path);
  return distinctDestinations(paths, allowed)
    ? new ChildDeliveries(entries, context.recovery, deps)
    : null;
}

type Read = (
  deps: FlowDeps,
  file: File,
  sha256: string,
  matches?: (text: string) => boolean,
) => Promise<string | null>;

function matchesOutput(entry: Entry, value: unknown): boolean {
  return (
    !entry.checks.length ||
    verifyDeliveryChecks(entry.checks, { [entry.file.node]: value }) === null
  );
}

function uncertain(result: ChildResult): boolean {
  return !result.usage || result.usageUncertain === true || result.partial === true;
}

function current(entry: Entry): boolean {
  const { file, receipt, context } = entry;
  return (
    !!receipt.physical &&
    admitted(context, file.path) &&
    currentVersion(file.path) === receipt.physical
  );
}

function sameObligation(row: SealedReceipt, expected: ChildReceipt): boolean {
  return (
    row.session === expected.session &&
    row.profile === expected.profile &&
    row.run === expected.run &&
    row.objective === expected.objective &&
    row.material === expected.material &&
    row.criterion === expected.criterion &&
    row.destination === expected.destination &&
    row.required === expected.required &&
    row.verify === expected.verify
  );
}

export class ChildDeliveries {
  constructor(
    private readonly entries: ReadonlyMap<string, Entry>,
    private readonly recovery: DeliveryRecovery | undefined,
    private readonly deps: FlowDeps,
  ) {
    recovery?.bind(() => this.receipts);
  }

  get recoveryFields() {
    if (!this.recovery) return {};
    return {
      tokens_spent_total: this.deps.budget.tokensSpent,
      child_recovery: this.recovery.invalid ? null : this.recovery.proof,
    };
  }

  async recover(read: Read): Promise<string | null> {
    const recovery = this.recovery;
    if (!recovery?.resuming) return null;
    if (recovery.invalid) return "invalid child recovery record";
    let fault: string | null = null;
    for (const [node, entry] of this.entries) {
      const row = entry.context.prior.find((r) => r.node === node);
      if (!row || !sameObligation(row, entry.receipt)) return "child obligation changed";
      entry.receipt = rebind(row, entry.receipt.segment);
    }
    // Restaurar todas as obrigações antes de persistir o primeiro reteste.
    for (const [node, entry] of this.entries) {
      const phase = recovery.state(node);
      if (phase === "pending") continue;
      const row = entry.receipt;
      if (phase === "uncertain") {
        fault ??= "child " + node + ": uncertain effect, operator decision required";
        continue;
      }
      if (
        phase === "cancelled" ||
        phase === "failed" ||
        row.status === "cancelled" ||
        row.status === "failed"
      ) {
        if (row.required) fault ??= "child " + node + ": " + phase;
        continue;
      }
      // O conteúdo continua exclusivamente no cache do run. O vínculo
      // com o filho, a saída e o arquivo é conferido antes de novo trabalho.
      if (!row.cell || !row.response) return "missing child response";
      const cached = recovery.cached(this.deps, node, row.cell);
      if (!cached || digest("response", cached.output) !== row.response)
        entry.receipt = { ...row, status: "failed" };
      else {
        entry.receipt = { ...row, status: "missing", cost: "reused" };
        await this.check(entry, cached.output, read);
      }
      if (entry.receipt.status !== "validated") {
        recovery.update(node, "failed");
        if (row.required) fault ??= "child " + node + ": " + entry.receipt.status;
      } else recovery.update(node, "collected");
      recovery.commit(this.deps);
    }
    return fault;
  }

  // Uma célula removida ou uma rota nova não reabre uma tentativa
  // anterior. Um novo despacho só cabe a uma obrigação ainda pendente.
  blocked(node: string): boolean {
    const entry = this.entries.get(node);
    return !!entry && !!this.recovery?.resuming && this.recovery.state(node) !== "pending";
  }

  get receipts(): readonly SealedReceipt[] {
    return Object.freeze([...this.entries.values()].map((e) => sealReceipt(e.receipt)));
  }

  start(causal: CausalContext): { delivery?: DeliveryRequest } {
    const entry = this.entries.get(causal.nodePath.at(-1) ?? "");
    if (!entry || causal.role !== "agent") return {};
    entry.nonce = randomUUID();
    entry.uncertain = false;
    entry.receipt = {
      ...entry.receipt,
      cell: causal.cellId,
      attempt: causal.attempt + 1,
      turn: 1,
      status: "missing",
      cost: "unknown",
      sub_id: null,
      physical: null,
      sha256: null,
      response: null,
    };
    const nonce = entry.nonce;
    const node = entry.file.node;
    const recovery = this.recovery;
    recovery?.update(node, "started", "unknown", null);
    recovery?.commit(this.deps);
    const live = (turn: number) =>
      entry.nonce === nonce &&
      entry.receipt.turn === turn &&
      recovery?.state(node) === "started" &&
      !stoppedByControl(this.deps.control);
    const delivery: DeliveryRequest = {
      path: entry.file.path,
      nonce,
      authorized: (subId, turn) =>
        !recovery ||
        (live(turn) && entry.receipt.sub_id === subId && recovery.held(this.deps.runId)),
      assigned: (subId, turn) => {
        if (!recovery) return;
        if (!live(turn) || !safeId(subId)) throw new Error("stale child assignment");
        if (entry.receipt.sub_id === subId) return;
        if (
          [...this.entries.values()].some(
            (other) => other !== entry && other.receipt.sub_id === subId,
          )
        )
          throw new Error("duplicate child assignment");
        entry.receipt = { ...entry.receipt, sub_id: subId };
        recovery.commit(this.deps);
      },
      confirm: (subId, turn, result) => {
        if (!recovery || !live(turn) || entry.receipt.sub_id !== subId) return;
        this.confirm(entry, subId, result, recovery);
      },
    };
    return { delivery: Object.freeze(delivery) };
  }

  private confirm(
    entry: Entry,
    sub: string,
    result: ChildResult,
    recovery: DeliveryRecovery,
  ): void {
    const { node } = entry.file;
    const before = entry.receipt;
    this.settle(node, sub, result);
    const response = entry.schema
      ? parseAndValidate(result.output, entry.schema)
      : { ok: true, value: result.output };
    const output = response.value;
    const { cell, physical, sha256, cost } = entry.receipt;
    const ready =
      result.status === "complete" && physical && sha256 && cell && response.ok && nonEmpty(output);
    if (ready) entry.receipt = { ...entry.receipt, response: digest("response", output) };
    const paid = resultUsage(result);
    recovery.update(
      node,
      ready ? "confirmed" : result.status === "cancelled" ? "cancelled" : "failed",
      cost === "measured" ? cost : "unknown",
      paid,
    );
    try {
      recovery.commit(
        this.deps,
        paid,
        ready && cell
          ? () => this.deps.cache.put(this.deps.runId, cell, node, output, paid)
          : undefined,
      );
    } catch (error) {
      entry.receipt = before;
      recovery.update(node, "uncertain", "unknown", null);
      throw error;
    }
  }

  correction(node: string, previous: ChildResult): void {
    const entry = this.entries.get(node);
    if (!entry) return;
    // Os tokens coletados são cumulativos. A precisão de um turno posterior
    // não transforma o consumo estimado ou ausente do anterior em medição.
    entry.uncertain ||= uncertain(previous);
    entry.receipt = {
      ...entry.receipt,
      turn: entry.receipt.turn + 1,
      status: "missing",
      physical: null,
      sha256: null,
      response: null,
      cost: "unknown",
    };
    this.recovery?.update(node, "started", "unknown");
    this.recovery?.commit(this.deps, resultUsage(previous));
  }

  settle(node: string, sub: string, result: ChildResult): void {
    const entry = this.entries.get(node);
    if (!entry || !safeId(sub)) return;
    const write = result.deliveryWrite;
    const cancelled = result.status === "cancelled" || result.status === "running";
    const confirmed =
      result.status === "complete" &&
      !result.artifactsDropped &&
      write &&
      write.nonce === entry.nonce &&
      write.subId === sub &&
      write.turn === entry.receipt.turn;
    entry.receipt = {
      ...entry.receipt,
      sub_id: sub,
      cost: entry.uncertain || uncertain(result) ? "unknown" : "measured",
      status: cancelled ? "cancelled" : result.status === "failed" ? "failed" : "missing",
      ...(confirmed ? { physical: write.physical, sha256: write.sha256 } : {}),
    };
  }

  output(node: string, output: unknown): void {
    const entry = this.entries.get(node);
    if (!entry) return;
    if (output !== null) entry.receipt = { ...entry.receipt, response: digest("response", output) };
    if (this.recovery?.state(node) === "confirmed") this.recovery.update(node, "collected");
  }

  replay(node: string, cell: string, { output, cost }: CacheLookup): boolean {
    const entry = this.entries.get(node);
    if (!entry) return false;
    const { receipt } = entry;
    if (receipt.cell !== cell || receipt.response !== digest("response", output)) {
      entry.receipt = { ...receipt, status: "failed" };
      this.recovery?.update(node, "failed");
      return true;
    }
    const state = this.recovery?.measure(node);
    const paid = state?.usage ?? cost;
    if (paid) addUsageToResult(this.deps.result, node, paid, null, null, state?.cost === "unknown");
    else this.deps.result.usageUncertainLeaves++;
    return true;
  }

  private async check(entry: Entry, value: unknown, read: Read): Promise<void> {
    const { receipt } = entry;
    const deps = this.deps;
    try {
      if (value === null || value === undefined || !matchesOutput(entry, value)) {
        entry.receipt = { ...receipt, status: "failed" };
        return;
      }
      if (!receipt.sha256 || !receipt.response) return;
      const matches = (text: string) =>
        receipt.verify === "text" || matchesOutput(entry, readDecision(text));
      const ok =
        current(entry) &&
        (await read(deps, entry.file, receipt.sha256, matches)) === null &&
        current(entry) &&
        !stoppedByControl(deps.control);
      entry.receipt = { ...receipt, status: ok ? "validated" : "failed" };
    } catch (error) {
      entry.receipt = { ...receipt, status: "failed" };
      if (error instanceof FanoutRejected) throw error;
    }
  }

  async verify(deps: FlowDeps, read: Read): Promise<string | null> {
    if (this.recovery?.stopped) return "child delivery storage failed";
    for (const [node, entry] of this.entries) {
      if (stoppedByControl(deps.control)) break;
      const { status } = entry.receipt;
      if (status === "missing" && this.recovery?.state(node) !== "uncertain") {
        await this.check(entry, deps.result.outputs[node], read);
        if (entry.receipt.status !== "validated") this.recovery?.update(node, "failed");
        this.recovery?.commit(deps);
      }
    }
    // A última leitura também pode ter coincidido com a substituição de
    // outro destino. Confira todas as versões no mesmo trecho síncrono.
    let failure: string | null = null;
    for (const [node, entry] of this.entries) {
      const { receipt } = entry;
      if (deps.control.cancelled) entry.receipt = { ...receipt, status: "cancelled" };
      else if (receipt.status === "validated") {
        try {
          if (!current(entry)) entry.receipt = { ...receipt, status: "failed" };
        } catch {
          entry.receipt = { ...receipt, status: "failed" };
        }
      }
      if (entry.receipt.status === "cancelled" || entry.receipt.status === "failed")
        this.recovery?.update(node, entry.receipt.status);
      if (entry.receipt.required && entry.receipt.status !== "validated")
        failure ??= "child " + node + ": " + entry.receipt.status;
    }
    return failure;
  }
}
