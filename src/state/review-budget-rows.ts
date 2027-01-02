import type Database from "better-sqlite3";

import type { ReviewLimits, ReviewSpend } from "../review/budget-isolated.js";
import { StateError } from "./errors.js";
import type { ReviewActor, ReviewDisposition, ReviewOwner, ReviewScope } from "./review-budget.js";
import { nullableInteger, safeInteger } from "./values.js";

type LimitMode = NonNullable<ReviewLimits["tokens"]>["mode"];

export interface AccountRow {
  readonly deadline_ms: bigint;
  readonly max_calls: bigint;
  readonly max_rounds: bigint;
  readonly max_in_flight: bigint;
  readonly tokens_cap: bigint | null;
  readonly tokens_mode: LimitMode | null;
  readonly cost_cap: bigint | null;
  readonly cost_mode: LimitMode | null;
  readonly author_calls: bigint;
  readonly author_rounds: bigint;
  readonly author_tokens: bigint;
  readonly author_cost: bigint;
  readonly author_unmeasured: bigint;
  readonly author_unpriced: bigint;
  readonly workflow_tokens: bigint;
  readonly workflow_cap: bigint | null;
  readonly workflow_opening_tokens: bigint;
  readonly shared_opening_tokens: bigint;
}

export interface ReservationRow {
  readonly task_id: string;
  readonly id: string;
  readonly fence: bigint;
  readonly actor: ReviewActor;
  readonly rounds: 0n | 1n;
  readonly quoted_tokens: bigint | null;
  readonly quoted_cost: bigint | null;
  readonly sent: 0n | 1n;
  readonly send_confirmed: 0n | 1n;
  readonly outcome: ReviewDisposition | null;
  readonly confirmed: 0n | 1n | null;
  readonly measured_tokens: bigint | null;
  readonly measured_cost: bigint | null;
  readonly workflow_accounted_through: bigint | null;
}

export interface WorkflowDebit {
  readonly tokens: number;
  readonly cap: number | null;
}

export function reviewStateError(code: string): StateError {
  return new StateError(code, code);
}

export function validCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export function count(value: bigint | number, label: string): number {
  const integer = safeInteger(value, label);
  if (integer < 0) throw reviewStateError("REVIEW_STATE");
  return integer;
}

export function optionalCount(value: bigint | null, label: string): number | null {
  return value === null ? null : count(value, label);
}

function threshold(cap: bigint | null, mode: LimitMode | null) {
  return cap !== null && mode !== null ? { cap: count(cap, "review cap"), mode } : undefined;
}

export function rowLimits(row: AccountRow): ReviewLimits {
  const tokens = threshold(row.tokens_cap, row.tokens_mode);
  const costMicros = threshold(row.cost_cap, row.cost_mode);
  return {
    deadlineMs: count(row.deadline_ms, "review deadline"),
    maxCalls: count(row.max_calls, "review calls"),
    maxRounds: count(row.max_rounds, "review rounds"),
    maxInFlight: count(row.max_in_flight, "review concurrency"),
    ...(tokens && { tokens }),
    ...(costMicros && { costMicros }),
  };
}

export function rowAuthor(row: AccountRow): ReviewSpend {
  return {
    calls: count(row.author_calls, "author calls"),
    rounds: count(row.author_rounds, "author rounds"),
    knownTokens: count(row.author_tokens, "author tokens"),
    estimatedCostMicros: count(row.author_cost, "author cost"),
    callsWithoutTokens: count(row.author_unmeasured, "author unmeasured"),
    callsWithoutCost: count(row.author_unpriced, "author unpriced"),
  };
}

export function lowerCap(a: number | null, b: number | null): number | null {
  if (a === null || b === null) return a ?? b;
  return Math.min(a, b);
}

export function workflowDebit(database: Database.Database, runId: string): WorkflowDebit {
  const row = database
    .prepare(
      `SELECT COALESCE(s.tokens_in, 0) AS input, COALESCE(s.tokens_out, 0) AS output,
              s.token_budget AS spend_cap, t.token_budget AS state_cap
       FROM (SELECT ? AS run_id) r
       LEFT JOIN workflow_run_spend s USING (run_id)
       LEFT JOIN workflow_run_state t USING (run_id)`,
    )
    .get(runId) as {
    readonly input: bigint;
    readonly output: bigint;
    readonly spend_cap: bigint | null;
    readonly state_cap: bigint | null;
  };
  // Validate every legacy cell before any aggregation can mask it.
  const cells = database
    .prepare("SELECT tokens_in, tokens_out FROM workflow_node_cost WHERE run_id = ?")
    .iterate(runId) as Iterable<{ readonly tokens_in: bigint; readonly tokens_out: bigint }>;
  let cellTokens = 0;
  for (const cell of cells) {
    const input = count(cell.tokens_in, "cell input tokens");
    const output = count(cell.tokens_out, "cell output tokens");
    cellTokens = count(cellTokens + input + output, "workflow cell tokens");
  }
  const input = count(row.input, "workflow input tokens");
  const output = count(row.output, "workflow output tokens");
  // Workflow recovery treats cells and the run ledger as two views of this history.
  return {
    tokens: Math.max(count(input + output, "workflow tokens"), cellTokens),
    cap: lowerCap(
      optionalCount(row.spend_cap, "workflow spend cap"),
      optionalCount(row.state_cap, "workflow state cap"),
    ),
  };
}

export function accountRow(database: Database.Database, scope: ReviewScope): AccountRow | null {
  return (
    (database
      .prepare("SELECT * FROM workflow_review_accounts WHERE run_id = ? AND task_id = ?")
      .get(scope.runId, scope.taskId) as AccountRow | undefined) ?? null
  );
}

export function liveFence(database: Database.Database, runId: string, now: number): number | null {
  const value = database
    .prepare(
      `SELECT f.fence FROM workflow_run_fence f JOIN workflow_run_locks l USING (run_id)
       WHERE f.run_id = ? AND l.expires_at > ?`,
    )
    .pluck()
    .get(runId, now / 1_000) as bigint | undefined;
  return nullableInteger(value ?? null, "review lease fence");
}

export function requireReviewOwner(
  database: Database.Database,
  runId: string,
  owner: ReviewOwner,
  now: number,
): void {
  const held = database
    .prepare(
      `SELECT 1 FROM workflow_run_fence f JOIN workflow_run_locks l USING (run_id)
       WHERE f.run_id = ? AND f.fence = ? AND l.holder = ? AND l.expires_at > ?`,
    )
    .get(runId, owner.fence, owner.holder, now / 1_000);
  if (!held) throw reviewStateError("REVIEW_OWNERSHIP");
}

export function runReservationRows(database: Database.Database, runId: string) {
  return database
    .prepare("SELECT * FROM workflow_review_reservations WHERE run_id = ?")
    .all(runId) as ReservationRow[];
}

export interface OpeningAuthorDebit {
  readonly author_tokens: bigint;
  readonly shared_opening_tokens: bigint;
  readonly author_unmeasured: bigint;
}

export function runAuthorOpening(database: Database.Database, runId: string) {
  return database
    .prepare(
      `SELECT author_tokens, shared_opening_tokens, author_unmeasured
              FROM workflow_review_accounts WHERE run_id = ?`,
    )
    .iterate(runId) as Iterable<OpeningAuthorDebit>;
}

export function runWorkflowDebit(
  database: Database.Database,
  runId: string,
  observed: WorkflowDebit,
): WorkflowDebit {
  const retained = database
    .prepare(
      `SELECT MAX(workflow_tokens) AS tokens, MIN(workflow_cap) AS cap
              FROM workflow_review_accounts WHERE run_id = ?`,
    )
    .get(runId) as { readonly tokens: bigint | null; readonly cap: bigint | null };
  return {
    tokens: Math.max(
      observed.tokens,
      optionalCount(retained.tokens, "retained workflow tokens") ?? 0,
    ),
    cap: lowerCap(observed.cap, optionalCount(retained.cap, "retained workflow cap")),
  };
}

export function reservationRow(
  database: Database.Database,
  scope: ReviewScope,
  id: string,
): ReservationRow | null {
  if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id))
    throw reviewStateError("REVIEW_RESERVATION");
  return (
    (database
      .prepare(
        "SELECT * FROM workflow_review_reservations WHERE run_id = ? AND task_id = ? AND id = ?",
      )
      .get(scope.runId, scope.taskId, id) as ReservationRow | undefined) ?? null
  );
}
