import type { ReviewBudgetDenial, ReviewQuote } from "../review/budget-isolated.js";
import { estimatedSum, pendingAttempt } from "./review-budget-balance.js";
import {
  count,
  optionalCount,
  type OpeningAuthorDebit,
  type ReservationRow,
  type WorkflowDebit,
} from "./review-budget-rows.js";

export function measureWorkflowBudget(
  workflow: WorkflowDebit,
  opening: Iterable<OpeningAuthorDebit>,
  reservations: readonly ReservationRow[],
  fence: number | null,
) {
  let tokens = workflow.tokens;
  let unmeasured = false;
  let reserved: number | null = 0;

  for (const row of opening) {
    const unmatched = count(row.author_tokens - row.shared_opening_tokens, "opening author debit");
    tokens = count(tokens + unmatched, "shared workflow debit");
    unmeasured ||= row.author_unmeasured > 0n;
  }
  for (const row of reservations) {
    const pending = pendingAttempt(row, fence);
    const measured = optionalCount(row.measured_tokens, "measured tokens");
    if (row.sent === 1n && row.workflow_accounted_through === null) {
      tokens = count(tokens + (measured ?? 0), "shared workflow debit");
      unmeasured ||= !pending && measured === null;
    }
    if (pending && measured === null)
      reserved = estimatedSum(reserved, optionalCount(row.quoted_tokens, "quoted tokens"));
  }
  return { cap: workflow.cap, tokens, reserved, unmeasured };
}

type WorkflowBalance = ReturnType<typeof measureWorkflowBudget>;

export function workflowBudgetDenial(
  { cap, tokens, unmeasured, reserved }: WorkflowBalance,
  quote?: ReviewQuote,
): ReviewBudgetDenial | null {
  if (cap === null) return null;
  if (unmeasured) return "unverifiable";
  if (quote === undefined) return tokens > cap ? "budget" : null;
  const projected = estimatedSum(estimatedSum(tokens, reserved), quote.tokens);
  if (projected === null) return "unverifiable";
  return projected > cap ? "budget" : null;
}
