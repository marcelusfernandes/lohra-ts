import { createHash } from "node:crypto";
import { resolve } from "node:path";

import {
  prepareChildren,
  type ChildDeliveries,
  type ChildDeliveryContext,
} from "./delivery-children.js";
import { FanoutRejected } from "./budget.js";
import { contentHash } from "./cache.js";
import {
  prepareDeliveryChecks,
  verifyDeliveryChecks,
  type PreparedDeliveryChecks,
} from "./delivery-checks.js";
import { asRecord, stoppedByControl } from "./engine-utils.js";
import { held } from "./flow-call.js";
import type { FlowDeps } from "./flow-strategies.js";
import { validateDraft202012 } from "./json-schema.js";
import type { ChildResult } from "./runtime.js";
import type { WorkflowSpec } from "./types.js";

type Fields = Readonly<Record<string, unknown>>;
type Artifact = Readonly<{ node: string; path: string }>;
type Output = Readonly<{ node: string; schema: Fields }>;
type Contracts = Readonly<{
  output: Output | null;
  files: readonly Artifact[];
  checks: PreparedDeliveryChecks | null;
}>;
export type DeliveryStatus = "validated" | "failed" | "unverified";
export type Receipts = Readonly<Record<string, string>>;

const MAX_ARTIFACTS = 8;
const MAX_RECEIPTS = 256;
const MAX_CONTRACT_BYTES = 16_384;

function only(row: Fields, names: readonly string[]): boolean {
  return Object.keys(row).every((name) => names.includes(name));
}

// Use an explicit, finite subset of Draft 2020-12. The general validator ignores unknown
// keywords and only inspects applicable branches. Here an invalid declaration must fail BEFORE
// the first side effect, including a typo or an invalid schema on an optional property.
function typed(value: unknown, depth = 0): value is Fields {
  const s = asRecord(value);
  if (!s || depth > 8 || typeof s.type !== "string") return false;
  switch (s.type) {
    case "object": {
      if (!only(s, ["type", "properties", "required", "additionalProperties"])) return false;
      if (s.additionalProperties !== undefined && typeof s.additionalProperties !== "boolean")
        return false;
      const properties = s.properties === undefined ? {} : asRecord(s.properties);
      if (!properties || Object.getPrototypeOf(properties) !== Object.prototype) return false;
      if (
        s.required !== undefined &&
        (!Array.isArray(s.required) ||
          !s.required.every((name) => typeof name === "string" && !(name in Object.prototype)))
      )
        return false;
      return Object.entries(properties).every(
        ([key, child]) => !(key in Object.prototype) && typed(child, depth + 1),
      );
    }
    case "array":
      return (
        only(s, ["type", "items", "minItems", "maxItems"]) &&
        (s.items === undefined || typed(s.items, depth + 1)) &&
        [s.minItems, s.maxItems].every(
          (n) => n === undefined || (typeof n === "number" && Number.isSafeInteger(n) && n >= 0),
        )
      );
    case "string": {
      if (
        !only(s, ["type", "pattern", "minLength", "maxLength"]) ||
        ![s.minLength, s.maxLength].every(
          (n) => n === undefined || (typeof n === "number" && Number.isSafeInteger(n) && n >= 0),
        )
      )
        return false;
      if (s.pattern === undefined) return true;
      // Anchored, no groups/alternation/counted repetitions or backreferences. Allow a single
      // optional token and a single trailing repetition, e.g. a CSV header followed by a row.
      const p = s.pattern;
      if (
        typeof p !== "string" ||
        !p.startsWith("^") ||
        p.length > 256 ||
        /[(){}|]|\\[0-9]/u.test(p) ||
        p.split("?").length > 2 ||
        /[+*](?!\$?$)/u.test(p)
      )
        return false;
      new RegExp(p, "u");
      return true;
    }
    case "number":
    case "integer":
      return (
        only(s, ["type", "minimum", "maximum"]) &&
        [s.minimum, s.maximum].every((n) => n === undefined || Number.isFinite(n))
      );
    default:
      return s.type === "boolean" && only(s, ["type"]);
  }
}

function safePath(path: unknown): path is string {
  if (typeof path !== "string" || path.length > 512 || /[\\:*?"<>|\p{Cc}]/u.test(path))
    return false;
  return path
    .split("/")
    .every(
      (part) =>
        part.length > 0 &&
        !/[. ]$/u.test(part) &&
        !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(part),
    );
}

function parse(spec: WorkflowSpec, args: Fields): Contracts | string | null {
  const raw = asRecord(spec.meta.contracts);
  if (
    !raw ||
    Object.getPrototypeOf(raw) !== Object.prototype ||
    !only(raw, ["input_schema", "output", "artifacts", "checks", "children"]) ||
    Object.keys(raw).length === 0 ||
    Buffer.byteLength(JSON.stringify(raw)) > MAX_CONTRACT_BYTES
  )
    return null;
  const { input_schema: input } = raw;
  if (input !== undefined && (!typed(input) || input.type !== "object")) return null;
  let output: Output | null = null;
  if ("output" in raw) {
    const o = asRecord(raw.output);
    if (
      !o ||
      !only(o, ["node", "schema"]) ||
      typeof o.node !== "string" ||
      !spec.node(o.node) ||
      !typed(o.schema)
    )
      return null;
    output = { node: o.node, schema: o.schema };
  }
  const files: Artifact[] = [];
  if ("artifacts" in raw) {
    if (
      !Array.isArray(raw.artifacts) ||
      raw.artifacts.length === 0 ||
      raw.artifacts.length > MAX_ARTIFACTS
    )
      return null;
    for (const value of raw.artifacts) {
      const a = asRecord(value);
      if (
        !a ||
        !only(a, ["node", "path"]) ||
        typeof a.node !== "string" ||
        spec.node(a.node)?.type !== "agent" ||
        !safePath(a.path) ||
        files.some((file) => file.path === a.path)
      )
        return null;
      files.push({ node: a.node, path: a.path });
    }
  }
  if (input && validateDraft202012(args, input).length) return "input_schema mismatch";
  let checks: PreparedDeliveryChecks | null = null;
  if (Object.hasOwn(raw, "checks")) {
    checks = prepareDeliveryChecks(raw.checks, args, (id) => spec.node(id) !== null);
    if (!checks) return "invalid checks or source data";
  }
  return { output, files, checks };
}

// The receipt binds just a successful producer cell, its exact file and the bytes written.
// A generic advisory manifest may include timed-out leaves, failed attempts or other writers.
// Never serialize file contents or trust text supplied by the agent as evidence of a write.
function key(cell: string, file: Artifact): string {
  return contentHash(cell, file.node, resolve(file.path));
}

export function receiptsOf(raw: unknown): Receipts {
  const entries = Object.entries(asRecord(raw) ?? {});
  if (entries.length > MAX_RECEIPTS) return {};
  const valid = /^[\da-f]{64}$/u;
  return Object.fromEntries(
    entries.filter(
      (entry): entry is [string, string] =>
        valid.test(entry[0]) && typeof entry[1] === "string" && valid.test(entry[1]),
    ),
  );
}

async function verifyFile(
  deps: FlowDeps,
  file: Artifact,
  digest: string,
  matches?: (text: string) => boolean,
): Promise<string | null> {
  const { runtime, budget } = deps;
  if (!runtime.callTool) return "read_file unavailable";
  budget.checkFanout(1);
  budget.charge();
  const result = await held(runtime.callTool.bind(runtime), {
    name: "read_file",
    args: { path: file.path },
    timeoutSeconds: 10,
    causalContext: {
      ...deps.causal("delivery", deps.cell(["delivery", file.node, file.path])),
      nodePath: [...deps.nodeScope, file.node],
    },
  });
  if (result.status !== "ok") return "read_file " + result.status;
  const envelope = asRecord(JSON.parse(result.output) as unknown);
  if (
    envelope?.ok !== true ||
    envelope.truncated !== false ||
    envelope.path !== file.path ||
    (envelope.utf8_bom !== undefined && envelope.utf8_bom !== true) ||
    typeof envelope.data !== "string"
  )
    return "invalid read_file response";
  const content = envelope.utf8_bom === true ? "\uFEFF" + envelope.data : envelope.data;
  if (createHash("sha256").update(content).digest("hex") !== digest) return "contents changed";
  return matches && !matches(envelope.data) ? "content mismatch" : null;
}

function fail(deps: FlowDeps, reason: string): false {
  deps.result.status = "failed";
  deps.result.deliveryStatus = "failed";
  deps.recordFault("meta.contracts: " + reason);
  return false;
}

export class Delivery {
  #plan: Contracts | null = null;
  #prior: Receipts = {};
  children: ChildDeliveries | undefined;
  readonly #writes = new Map<string, string>();
  readonly #proof = new Map<string, string>();

  get receipts(): Receipts {
    return Object.fromEntries(this.#proof);
  }

  merge(nested: Delivery): void {
    for (const [id, digest] of nested.#proof)
      if (this.#proof.size < MAX_RECEIPTS) this.#proof.set(id, digest);
  }

  prepare(
    deps: FlowDeps,
    spec: WorkflowSpec,
    args: Fields,
    prior: Receipts,
    context?: ChildDeliveryContext,
  ): boolean {
    this.#prior = prior;
    if (!Object.hasOwn(spec.meta, "contracts") || stoppedByControl(deps.control)) return true;
    try {
      const plan = parse(spec, args);
      if (plan === null) return fail(deps, "invalid declaration");
      if (typeof plan === "string") return fail(deps, plan);
      const raw = asRecord(spec.meta.contracts);
      if (raw && Object.hasOwn(raw, "children")) {
        const children = plan.files.length
          ? null
          : prepareChildren(raw.children, context, deps, spec, args, plan.checks);
        if (!children) return fail(deps, "invalid child delivery declaration or destination");
        this.children = children;
      }
      this.#plan = plan;
      return true;
    } catch {
      return fail(deps, "invalid schema or declaration");
    }
  }

  async recover(deps: FlowDeps): Promise<boolean> {
    try {
      const fault = await this.children?.recover(verifyFile);
      return fault ? fail(deps, fault) : true;
    } catch {
      return fail(deps, "child recovery failed");
    }
  }

  // On replay only a receipt carried by this run for the exact cache cell can be used.
  record(node: string, cell: string, completed?: ChildResult): void {
    for (const file of this.#plan?.files ?? []) {
      if (file.node !== node) continue;
      const id = key(cell, file);
      const digest =
        completed === undefined
          ? this.#prior[id]
          : completed.artifactsDropped
            ? undefined
            : completed.artifacts?.findLast((a) => resolve(a.path) === resolve(file.path))?.sha256;
      if (digest && /^[\da-f]{64}$/u.test(digest)) {
        this.#proof.set(id, digest);
        this.#writes.set(file.path, digest);
      }
    }
  }

  async verify(deps: FlowDeps): Promise<void> {
    const { control, result } = deps;
    if (!this.#plan) return;
    const { output, files, checks } = this.#plan;
    if (!output && files.length === 0 && !checks && !this.children) return;
    try {
      const issue = await this.children?.verify(deps, verifyFile);
      if (stoppedByControl(control)) return;
      if (issue) {
        fail(deps, issue);
        return;
      }
      if (
        output &&
        (!Object.hasOwn(result.outputs, output.node) ||
          validateDraft202012(result.outputs[output.node], output.schema).length)
      ) {
        fail(deps, "output schema mismatch");
        return;
      }
      if (checks) {
        const cause = verifyDeliveryChecks(checks, result.outputs);
        if (cause) {
          fail(deps, cause);
          return;
        }
      }
      for (const [i, file] of files.entries()) {
        const digest = this.#writes.get(file.path);
        const cause = digest ? await verifyFile(deps, file, digest) : "missing confirmed write";
        if (stoppedByControl(control)) return;
        if (cause) {
          fail(deps, "artifact " + String(i) + ": " + cause);
          return;
        }
      }
      if (result.status === "complete" && result.faults.length === 0 && result.nullCount === 0)
        result.deliveryStatus = "validated";
    } catch (error) {
      if (stoppedByControl(control)) return;
      if (error instanceof FanoutRejected) {
        result.capTrips += 1;
        fail(deps, "artifact read budget exhausted");
      } else fail(deps, "invalid output or artifact read failed");
    }
  }
}
