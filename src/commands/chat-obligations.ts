import {
  hostVerifier,
  prepareObligations,
  type Obligation,
  type Rule,
  type Task,
} from "./chat-obligations-contract.js";
import { prepareVerification, verificationSource, type Verification } from "./chat-verification.js";
import { CompositeVerification } from "./chat-composite.js";

type Status = "validated" | "failed" | "blocked" | "pending";
type Result = Obligation & Readonly<{ status: Status }>;
export interface ObligationResult {
  readonly status: Exclude<Status, "pending"> | "partial" | "unverified";
  readonly obligations: readonly Result[];
}

// This handle identifies one host observation by reference, never by its
// JSON fields. A model, a receipt or a replayed tool call cannot supply it.
export interface ObligationEvidence {
  readonly id: string;
}

type Observation = Readonly<{ status: Status; stamp?: string | number | symbol }>;
type Event = Observation &
  Readonly<{
    handle: ObligationEvidence;
    batch: number;
  }>;
type Row = Readonly<{
  item: Obligation;
  event: Event | undefined;
  after: readonly string[];
  optionalFile: "original" | "written" | "unknown" | null;
  status: Status;
}>;

function invalid(): never {
  throw new Error("CHAT_VERIFY_INVALID_EVIDENCE");
}

function observed(rule: Rule): Observation {
  const { verifier, item } = rule;
  if (!verifier) return { status: "pending" };
  const error =
    verifier.kind === "file" && item.kind === "file"
      ? verifier.checkFile()
      : verifier.check("final");
  if (error) {
    if (
      error === "CHAT_VERIFY_MISSING_WRITE" ||
      error === "CHAT_VERIFY_MISSING_REREAD" ||
      error === "CHAT_VERIFY_MISSING_COMMAND"
    )
      return { status: "pending" };
    return { status: "failed" };
  }
  if (verifier.kind === "file") {
    const stamp = item.kind === "reread" ? verifier.rereadIdentity : verifier.writeIdentity;
    return stamp ? { status: "validated", stamp } : { status: "failed" };
  }
  // Never use .extra(true) to decide acceptance. Only consult the counter
  // after the command verifier independently checked its physical proof.
  const attempts = verifier.extra(false).delivery?.receipt?.attempts;
  return typeof attempts === "number" && attempts > 0
    ? { status: "validated", stamp: attempts }
    : { status: "failed" };
}

// A denied proposal says nothing about whether this target was changed
// earlier. Only a pinned original needs no write event to order the test.
function optionalFile(rule: Rule, now: Observation, event: Event | undefined): Row["optionalFile"] {
  if (rule.item.kind !== "file" || rule.item.required || rule.verifier?.kind !== "file")
    return null;
  if (now.status === "validated" && event && event.batch > 0 && event.stamp === now.stamp)
    return "written";
  return rule.verifier.originalIntact() ? "original" : "unknown";
}

function revalidate(now: Observation, event: Event | undefined): Status {
  if (event?.status === "blocked") return "blocked";
  if (now.status === "failed" || event?.status === "failed") return "failed";
  if (event?.status !== "validated") return "pending";
  return now.status === "validated" && now.stamp === event.stamp ? "validated" : "failed";
}

// Keep the witness set private and immutable. Evaluation has no access to
// a live verifier, a directory, a dispatch callback or a permission decision.
type Snapshot = Readonly<Record<string, never>>;
const snapshots = new WeakMap<Snapshot, readonly Row[]>();

export interface ObligationPlan {
  readonly task: Task;
  readonly obligations: readonly Obligation[];
  verifier(id: string): ReturnType<typeof hostVerifier>;
  evidence(id: string, batch: number): ObligationEvidence;
  blocked(id: string): ObligationEvidence;
  snapshot(): Snapshot;
}

function observePlan(plan: ReturnType<typeof prepareObligations>): ObligationPlan {
  const events = new Map<string, Event>();
  const ports = new Map<Verification, ReturnType<typeof hostVerifier>>();
  const find = (id: string) => plan.rules.find((rule) => rule.item.id === id) ?? invalid();
  const remember = (rule: Rule, batch: number, observation: Observation) => {
    const { id } = rule.item;
    const handle = Object.freeze({ id });
    events.set(id, Object.freeze({ ...observation, batch, handle }));
    return handle;
  };
  return Object.freeze({
    task: plan.task,
    obligations: Object.freeze(plan.rules.map((rule) => rule.item)),
    verifier(id: string) {
      const verifier = find(id).verifier ?? invalid();
      const port = ports.get(verifier) ?? hostVerifier(verifier);
      ports.set(verifier, port);
      return port;
    },
    evidence(id: string, batch: number) {
      const rule = find(id);
      if (!rule.verifier || !Number.isSafeInteger(batch) || batch < 1) invalid();
      const observation = plan.current() ? observed(rule) : { status: "failed" as const };
      const previous = events.get(id);
      // Asking for a handle twice cannot move the same proof to a later batch.
      if (previous && observation.status === "validated" && observation.stamp === previous.stamp)
        return previous.handle;
      return remember(rule, batch, observation);
    },
    blocked(id: string) {
      const rule = find(id);
      if (rule.item.kind === "file" && rule.verifier?.kind === "file")
        rule.verifier.invalidateRead();
      const now = observed(rule);
      const previous = events.get(id);
      // Carry the batch of this exact physical write across later denials.
      // A denial cannot supply a missing batch, or move an earlier write.
      const batch =
        rule.item.kind === "file" &&
        now.status === "validated" &&
        previous &&
        previous.stamp === now.stamp
          ? previous.batch
          : 0;
      return remember(rule, batch, { ...now, status: "blocked" });
    },
    snapshot() {
      const current = plan.current();
      const handle = Object.freeze(Object.create(null) as Snapshot);
      snapshots.set(
        handle,
        plan.rules.map((rule) => {
          const event = events.get(rule.item.id);
          const now: Observation = current ? observed(rule) : { status: "failed" };
          return Object.freeze({
            item: rule.item,
            after: Object.freeze([...rule.after]),
            event,
            status: current ? revalidate(now, event) : "failed",
            optionalFile: current ? optionalFile(rule, now, event) : null,
          });
        }),
      );
      return handle;
    },
  });
}

/** Host preflight only. A new task, revision or turn requires a fresh plan. */
export function loadObligations(cwd: string, source: string, task: Task): ObligationPlan {
  try {
    return observePlan(prepareObligations(cwd, source, task));
  } catch {
    // Native errors can contain paths or bytes of the contract.
    throw new Error("CHAT_VERIFY_INVALID_CONTRACT");
  }
}

// Keep the snapshot constructor private. A caller with raw rules cannot
// turn a bare file receipt into a witness accepted by evaluateObligations.
export function loadChatVerification(
  cwd: string,
  source: string,
  request: string,
): Verification | CompositeVerification {
  try {
    const input = verificationSource(cwd, source);
    if (typeof input.data === "object" && input.data && Object.hasOwn(input.data, "version"))
      return new CompositeVerification(cwd, input, request, (prepared) => {
        const plan = observePlan(prepared);
        return {
          task: plan.task,
          obligations: plan.obligations,
          blocked: plan.blocked.bind(plan),
          evidence: plan.evidence.bind(plan),
          evaluate: (events) => evaluateObligations(plan.snapshot(), events),
        };
      });
    return prepareVerification(cwd, input, input.data);
  } catch {
    throw new Error("CHAT_VERIFY_INVALID_CONTRACT");
  }
}

function overall(items: readonly Result[]): ObligationResult["status"] {
  const mandatory = items.filter((item) => item.required);
  if (!mandatory.length || mandatory.some((item) => item.status === "failed")) return "failed";
  if (mandatory.some((item) => item.status === "blocked")) return "blocked";
  if (mandatory.every((item) => item.status === "validated")) return "validated";
  return items.some((item) => item.status === "validated") ? "partial" : "unverified";
}

function result(row: Row, rows: readonly Row[], supplied: ReadonlySet<unknown>): Result {
  const { item, event, status } = row;
  if (status !== "validated") return { ...item, status };
  if (!event || !supplied.has(event.handle)) return { ...item, status: "pending" };
  for (const id of row.after) {
    const file = rows.find((r) => r.item.id === id);
    if (item.kind === "command" && file?.optionalFile) {
      if (file.optionalFile === "original") continue;
      if (file.optionalFile === "unknown") return { ...item, status: "failed" };
    } else if (file?.status !== "validated") {
      // Only an actual, still-current write can support a fresh reread
      // after another proposal was blocked. An intact original cannot.
      if (item.kind !== "reread" || file?.status !== "blocked" || file.optionalFile !== "written")
        return { ...item, status: "pending" };
    }
    if (!file.event || !supplied.has(file.event.handle)) return { ...item, status: "pending" };
    if (event.batch <= file.event.batch) return { ...item, status: "failed" };
  }
  return { ...item, status };
}

/** Pure evaluation of a point-in-time snapshot. Only the most recent
 * host observation per criterion may appear, in any order. */
export function evaluateObligations(
  snapshot: Snapshot,
  evidence: readonly unknown[],
): ObligationResult {
  const rows = snapshots.get(snapshot) ?? invalid();
  const supplied = new Set<unknown>();
  let bad = !Array.isArray(evidence) || evidence.length > rows.length;
  if (!bad) {
    for (let i = 0; i < evidence.length; i++) {
      const value = evidence[i];
      if (supplied.has(value) || !rows.some((row) => row.event && row.event.handle === value)) {
        bad = true;
        break;
      }
      supplied.add(value);
    }
  }
  const obligations = rows.map((row): Result =>
    bad ? { ...row.item, status: "failed" } : result(row, rows, supplied),
  );
  return { status: overall(obligations), obligations };
}
