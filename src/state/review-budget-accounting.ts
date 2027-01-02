import type Database from "better-sqlite3";

import type { ReviewScope } from "./review-budget.js";
import {
  optionalCount,
  reservationRow,
  reviewStateError,
  validCount,
} from "./review-budget-rows.js";

export function attachWorkflowAccounting(
  database: Database.Database,
  scope: ReviewScope,
  id: string,
  end: number,
  openingTokens: number,
  observedTokens: number,
): void {
  const attempt = reservationRow(database, scope, id);
  if (attempt?.actor !== "author" || attempt.sent !== 1n || !validCount(end))
    throw reviewStateError("REVIEW_ACCOUNTING");
  const tokens = optionalCount(attempt.measured_tokens, "reconciled measurement");
  if (tokens === null || tokens === 0) throw reviewStateError("REVIEW_ACCOUNTING");
  const previous = optionalCount(attempt.workflow_accounted_through, "accounting endpoint");
  if (previous !== null) {
    if (previous !== end) throw reviewStateError("REVIEW_ACCOUNTING");
    return;
  }
  const start = end - tokens;
  if (start < openingTokens || end > observedTokens) throw reviewStateError("REVIEW_ACCOUNTING");

  // The lease and immediate transaction cover all tasks of the run. One
  // interval of the workflow counter cannot substantiate two different calls.
  const intersection = database
    .prepare(
      `SELECT 1 FROM workflow_review_reservations
       WHERE run_id = ? AND workflow_accounted_through > ?
         AND workflow_accounted_through - measured_tokens < ?
       LIMIT 1`,
    )
    .get(scope.runId, start, end);
  if (intersection) throw reviewStateError("REVIEW_ACCOUNTING");
  database
    .prepare(
      `UPDATE workflow_review_reservations SET workflow_accounted_through = ?
       WHERE run_id = ? AND task_id = ? AND id = ?`,
    )
    .run(end, scope.runId, scope.taskId, id);
}
