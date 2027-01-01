import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { FanoutRejected } from "./budget.js";
import { type PreparedDeliveryChecks, verifyDeliveryChecks } from "./delivery-checks.js";
import {
  MAX_CHILDREN,
  safeId,
  sealReceipt,
  type ChildReceipt,
  type SealedReceipt,
} from "./delivery-receipts.js";
import { currentVersion } from "./delivery-write.js";
import { stoppedByControl } from "./engine-utils.js";
import type { FlowDeps } from "./flow-strategies.js";
import { digest, isRecord, readDecision } from "./resume-identity-json.js";
import type { CausalContext, ChildResult, DeliveryRequest, LeafToolDispatch } from "./runtime.js";
import type { WorkflowSpec } from "./types.js";

type Fields = Readonly<Record<string, unknown>>;
type File = Readonly<{ node: string; path: string }>;
export interface ChildDeliveryContext {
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
    const key = path.normalize("NFC").toUpperCase();
    if (
      paths.some(
        (other) => key === other || key.startsWith(other + "/") || other.startsWith(key + "/"),
      ) ||
      !admitted(context, path)
    )
      return null;
    // checkedDestination recusa links em qualquer componente, inclusive
    // alvos pendentes, arquivos com outros nomes físicos e arquivos especiais.
    currentVersion(path);
    paths.push(key);
    entries.set(node, {
      context,
      file: { node, path },
      checks: own,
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
  return [...entries.values()].some((e) => e.receipt.required)
    ? new ChildDeliveries(entries)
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

export class ChildDeliveries {
  constructor(private readonly entries: ReadonlyMap<string, Entry>) {}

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
    return { delivery: Object.freeze({ path: entry.file.path, nonce: entry.nonce }) };
  }

  correction(node: string, previous: ChildResult): void {
    const entry = this.entries.get(node);
    if (!entry) return;
    // Os tokens coletados são cumulativos. A precisão de um turno posterior
    // não transforma o consumo estimado ou ausente do anterior em medição.
    entry.uncertain ||= uncertain(previous);
    entry.receipt = { ...entry.receipt, turn: entry.receipt.turn + 1 };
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
    if (entry && output !== null)
      entry.receipt = { ...entry.receipt, response: digest("response", output) };
  }

  replay(node: string, cell: string, output: unknown): void {
    const entry = this.entries.get(node);
    if (!entry) return;
    const row = entry.context.prior.find((r) => r.node === node);
    const expected = { ...entry.receipt, cell, response: digest("response", output) };
    entry.receipt = { ...expected, cost: "reused" };
    if (
      !row ||
      (row.status !== "validated" && row.status !== "missing") ||
      !row.sub_id ||
      !row.physical ||
      !row.sha256 ||
      row.session !== expected.session ||
      row.profile !== expected.profile ||
      row.run !== expected.run ||
      row.cell !== cell ||
      row.response !== expected.response ||
      row.objective !== expected.objective ||
      row.material !== expected.material ||
      row.criterion !== expected.criterion ||
      row.destination !== expected.destination ||
      row.required !== expected.required ||
      row.verify !== expected.verify
    )
      return;
    entry.receipt = {
      ...entry.receipt,
      sub_id: row.sub_id,
      attempt: row.attempt,
      turn: row.turn,
      source_segment: row.source_segment,
      physical: row.physical,
      sha256: row.sha256,
    };
  }

  async verify(deps: FlowDeps, read: Read): Promise<string | null> {
    for (const [node, entry] of this.entries) {
      if (stoppedByControl(deps.control)) break;
      const { receipt } = entry;
      if (receipt.status !== "missing") continue;
      try {
        const value = deps.result.outputs[node];
        if (value === null || value === undefined || !matchesOutput(entry, value)) {
          entry.receipt = { ...receipt, status: "failed" };
          continue;
        }
        if (!receipt.sha256 || !receipt.response) continue;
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
      if (entry.receipt.required && entry.receipt.status !== "validated")
        failure ??= "child " + node + ": " + entry.receipt.status;
    }
    return failure;
  }
}
