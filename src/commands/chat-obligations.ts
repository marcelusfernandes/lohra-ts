import {
  hostVerifier,
  prepareObligations,
  type Obligation,
  type Rule,
  type Task,
} from "./chat-obligations-contract.js";
import type { Verification } from "./chat-verification.js";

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

type Observation = Readonly<{ status: Status; stamp?: string | number }>;
type Event = Observation &
  Readonly<{
    handle: ObligationEvidence;
    batch: number;
  }>;
type Row = Readonly<{
  item: Obligation;
  event: Event | undefined;
  after: readonly string[];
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
    const stamp = verifier.writeIdentity;
    return stamp ? { status: "validated", stamp } : { status: "failed" };
  }
  // Never use .extra(true) to decide acceptance. Only consult the counter
  // after the command verifier independently checked its physical proof.
  const attempts = verifier.extra(false).delivery?.receipt?.attempts;
  return typeof attempts === "number" && attempts > 0
    ? { status: "validated", stamp: attempts }
    : { status: "failed" };
}

function revalidate(rule: Rule, event: Event | undefined): Status {
  if (event?.status === "blocked") return "blocked";
  const now = observed(rule);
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
      return remember(rule, 0, { ...observed(rule), status: "blocked" });
    },
    snapshot() {
      const current = plan.current();
      const handle = Object.freeze(Object.create(null) as Snapshot);
      snapshots.set(
        handle,
        plan.rules.map((rule) => {
          const event = events.get(rule.item.id);
          return Object.freeze({
            item: rule.item,
            after: Object.freeze([...rule.after]),
            event,
            status: current ? revalidate(rule, event) : "failed",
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
    if (item.kind === "command" && file && !file.item.required && file.status === "pending")
      continue;
    if (!file?.event || file.status !== "validated" || !supplied.has(file.event.handle))
      return { ...item, status: "pending" };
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
