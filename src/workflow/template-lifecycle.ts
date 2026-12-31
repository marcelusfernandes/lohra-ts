import { loadsOr } from "./jsonio.js";

export interface TemplateLifecycle {
  readonly state: "trial" | "active" | "demoted";
  readonly reason: "no_gate" | "insufficient_evidence" | "validated_streak" | "failed_streak";
  /** Current streaks saturate at the decision threshold. */
  readonly successes: number;
  readonly failures: number;
}

export type Outcome = "validated" | "unverified" | "failed";
export type Transition = Exclude<TemplateLifecycle["state"], "trial">;
type Fields = Readonly<Record<string, unknown>>;
function record(value: unknown): Fields | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Fields)
    : undefined;
}

// A declaration alone is never evidence. Delivery validates the full contract
// and issues the host verdict. An input schema alone cannot verify a delivery.
function hasGate(meta: Fields | undefined): boolean {
  const contracts = record(meta?.contracts);
  const output = record(contracts?.output);
  return (
    (typeof output?.node === "string" && !!record(output.schema)) ||
    (Array.isArray(contracts?.checks) && contracts.checks.length > 0) ||
    (Array.isArray(contracts?.artifacts) && contracts.artifacts.length > 0)
  );
}

export function templateOutcome(
  runId: string,
  fields: {
    readonly status: string;
    readonly pauseReason: string | null;
    readonly specJson: string | null;
    readonly pausePayloadJson: string | null;
  },
): Outcome | null {
  const failure = fields.status === "failed" || fields.status === "degraded";
  if (!failure && fields.status !== "paused" && fields.status !== "complete") return null;
  const payload = record(loadsOr(fields.pausePayloadJson, null));
  const escalation =
    payload?.escalation_triggered === true ||
    (fields.status === "paused" && fields.pauseReason === "escalated");
  if (fields.status === "paused" && !escalation) return null;
  const meta = record(record(loadsOr(fields.specJson, null))?.meta);
  if (record(meta?.origin)?.run_id === runId) return null;
  if (failure || payload?.delivery_status === "failed" || payload?.prior_degraded === true)
    return "failed";
  return !escalation && hasGate(meta) && payload?.delivery_status === "validated"
    ? "validated"
    : "unverified";
}

export function lifecycleFromEvidence(
  meta: Fields,
  last: Transition | undefined,
  tail: readonly Outcome[],
): TemplateLifecycle {
  const gate = hasGate(meta);
  const state = !gate && last === "active" ? "trial" : (last ?? "trial");
  const streak = tail[0] === tail[1] ? 2 : 1;
  return Object.freeze({
    state,
    reason: !gate
      ? "no_gate"
      : state === "demoted"
        ? "failed_streak"
        : state === "active"
          ? "validated_streak"
          : "insufficient_evidence",
    successes: gate && tail[0] === "validated" ? streak : 0,
    failures: tail[0] === "failed" ? streak : 0,
  });
}
