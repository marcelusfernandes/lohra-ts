import { reviewAdmissionDenial, reviewMeasuredDenial } from "../review/budget-isolated.js";
import type {
  ReviewBudgetDenial,
  ReviewLimits,
  ReviewMeasurement,
  ReviewQuote,
  ReviewSpend,
} from "../review/budget-isolated.js";
import type { ReviewBalance } from "./review-budget.js";
import {
  count,
  lowerCap,
  optionalCount,
  rowAuthor,
  rowLimits,
  type AccountRow,
  type ReservationRow,
  type WorkflowDebit,
} from "./review-budget-rows.js";

const emptySpend: ReviewSpend = {
  calls: 0,
  rounds: 0,
  knownTokens: 0,
  estimatedCostMicros: 0,
  callsWithoutTokens: 0,
  callsWithoutCost: 0,
};

function plus(a: ReviewSpend, b: ReviewSpend): ReviewSpend {
  return {
    calls: count(a.calls + b.calls, "review used calls"),
    rounds: count(a.rounds + b.rounds, "review used rounds"),
    knownTokens: count(a.knownTokens + b.knownTokens, "review measured tokens"),
    estimatedCostMicros: count(a.estimatedCostMicros + b.estimatedCostMicros, "review cost"),
    callsWithoutTokens: count(a.callsWithoutTokens + b.callsWithoutTokens, "review unmeasured"),
    callsWithoutCost: count(a.callsWithoutCost + b.callsWithoutCost, "review unpriced"),
  };
}

function estimatedSum(a: number | null, b: number | null): number | null {
  if (a === null || b === null || !Number.isSafeInteger(a + b)) return null;
  return a + b;
}

function charged(row: ReservationRow, pending: boolean): ReviewSpend {
  const tokens = optionalCount(row.measured_tokens, "measured tokens");
  const cost = optionalCount(row.measured_cost, "measured cost");
  return {
    calls: 1,
    rounds: Number(row.rounds),
    knownTokens: tokens ?? 0,
    estimatedCostMicros: cost ?? 0,
    callsWithoutTokens: !pending && tokens === null ? 1 : 0,
    callsWithoutCost: !pending && cost === null ? 1 : 0,
  };
}

export function quoteOf(row: ReservationRow): ReviewQuote {
  return {
    rounds: row.rounds === 0n ? 0 : 1,
    tokens: optionalCount(row.quoted_tokens, "quoted tokens"),
    costMicros: optionalCount(row.quoted_cost, "quoted cost"),
  };
}

export function measureBalance(
  row: AccountRow,
  reservations: readonly ReservationRow[],
  liveFence: number | null,
  workflow: WorkflowDebit,
  except?: string,
): ReviewBalance {
  let authorAdditions = emptySpend;
  let reviewer = emptySpend;
  let inFlight = 0;
  let unconfirmed = 0;
  let confirmedSends = 0;
  let sharedTokens = count(row.shared_opening_tokens, "shared opening tokens");
  let reserved = {
    calls: 0,
    rounds: 0,
    tokens: 0 as number | null,
    costMicros: 0 as number | null,
  };
  for (const attempt of reservations) {
    if (attempt.id === except) continue;
    const live = Number(attempt.fence) === liveFence;
    const sent = attempt.sent === 1n;
    if (!sent && !live) continue;
    const pending = live && attempt.outcome === null;
    if (sent) {
      if (attempt.send_confirmed === 1n) confirmedSends++;
      if (attempt.actor === "author") {
        const entry = charged(attempt, pending);
        authorAdditions = plus(authorAdditions, entry);
        if (attempt.workflow_accounted_through !== null)
          sharedTokens = count(sharedTokens + entry.knownTokens, "shared author tokens");
      } else reviewer = plus(reviewer, charged(attempt, pending));
      if (!pending && attempt.confirmed !== 1n) unconfirmed++;
    }
    if (pending) {
      const quote = quoteOf(attempt);
      reserved = {
        calls: reserved.calls + (sent ? 0 : 1),
        rounds: reserved.rounds + (sent ? 0 : quote.rounds),
        tokens: estimatedSum(reserved.tokens, attempt.measured_tokens === null ? quote.tokens : 0),
        costMicros: estimatedSum(
          reserved.costMicros,
          attempt.measured_cost === null ? quote.costMicros : 0,
        ),
      };
      inFlight++;
    }
  }
  const author = plus(rowAuthor(row), authorAdditions);
  const workflowTokenDebit = Math.max(
    workflow.tokens,
    count(row.workflow_tokens, "observed workflow tokens"),
  );
  const unmatchedAuthor = count(author.knownTokens - sharedTokens, "unmatched author tokens");
  return {
    limits: rowLimits(row),
    used: plus(author, reviewer),
    author,
    reviewer,
    workflowTokenDebit,
    aggregateTokenDebit: count(
      workflowTokenDebit + unmatchedAuthor + reviewer.knownTokens,
      "aggregate token debit",
    ),
    workflowCap: lowerCap(workflow.cap, optionalCount(row.workflow_cap, "stored workflow cap")),
    confirmedSends,
    inFlight: inFlight + unconfirmed,
    unconfirmed,
    reserved,
  };
}

function tokensLimit(limits: ReviewLimits, workflowCap: number | null): ReviewLimits["tokens"] {
  if (workflowCap === null) return limits.tokens;
  return {
    cap: Math.min(workflowCap, limits.tokens?.cap ?? workflowCap),
    mode: limits.tokens?.mode ?? "estimated",
  };
}

function effectiveDebit(balance: ReviewBalance): ReviewSpend {
  return { ...balance.used, knownTokens: balance.aggregateTokenDebit };
}

export function balanceDenial(
  balance: ReviewBalance,
  quote: ReviewQuote,
  now: number,
): ReviewBudgetDenial | null {
  const { limits, workflowCap, inFlight, reserved } = balance;
  const tokens = tokensLimit(limits, workflowCap);
  const denial = reviewAdmissionDenial(
    { ...limits, ...(tokens && { tokens }) },
    { used: effectiveDebit(balance), inFlight, reserved },
    quote,
    now,
  );
  return denial ?? (balance.unconfirmed > 0 ? "unverifiable" : null);
}

export function measuredBalanceDenial(balance: ReviewBalance): ReviewBudgetDenial | null {
  if (balance.unconfirmed > 0) return "unverifiable";
  return reviewMeasuredDenial(
    tokensLimit(balance.limits, balance.workflowCap),
    balance.limits.costMicros,
    effectiveDebit(balance),
  );
}

export function measurementOf(row: ReservationRow): ReviewMeasurement {
  return {
    tokens: optionalCount(row.measured_tokens, "measured tokens"),
    costMicros: optionalCount(row.measured_cost, "measured cost"),
  };
}
