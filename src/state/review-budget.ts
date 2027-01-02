import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type Database from "better-sqlite3";

import type {
  ReviewBudgetDenial,
  ReviewCapacity,
  ReviewLimits,
  ReviewMeasurement,
  ReviewQuote,
  ReviewSpend,
} from "../review/budget-isolated.js";
import {
  balanceDenial,
  measureBalance,
  measuredBalanceDenial,
  measurementOf,
  quoteOf,
} from "./review-budget-balance.js";
import { attachWorkflowAccounting } from "./review-budget-accounting.js";
import {
  accountRow,
  count,
  liveFence,
  lowerCap,
  optionalCount,
  requireReviewOwner,
  reservationRow,
  reservationRows,
  reviewStateError,
  rowAuthor,
  rowLimits,
  validCount,
  workflowDebit,
  type AccountRow,
  type ReservationRow,
} from "./review-budget-rows.js";

export interface ReviewScope {
  readonly runId: string;
  readonly taskId: string;
}

export interface ReviewOwner {
  readonly holder: string;
  readonly fence: number;
}

export type ReviewActor = "author" | "reviewer";
export type ReviewDisposition = "completed" | "failed" | "cancelled";

export interface ReviewSettlement {
  readonly outcome: ReviewDisposition;
  readonly confirmed: boolean;
  readonly measurement: ReviewMeasurement | null;
}

export type ReviewAdmission = { readonly id: string } | { readonly denial: ReviewBudgetDenial };

export interface ReviewBalance extends ReviewCapacity {
  readonly limits: ReviewLimits;
  readonly author: ReviewSpend;
  readonly reviewer: ReviewSpend;
  readonly workflowTokenDebit: number;
  readonly aggregateTokenDebit: number;
  readonly workflowCap: number | null;
  readonly confirmedSends: number;
  readonly unconfirmed: number;
}

const workflowId = /^[a-zA-Z0-9_-]{1,128}$/;
const opaqueTaskId = /^[a-f0-9]{32}$/;
const timeoutRollback = new Error("REVIEW_DEADLINE");

function validateScope(scope: ReviewScope): void {
  if (
    typeof scope.runId !== "string" ||
    !workflowId.test(scope.runId) ||
    typeof scope.taskId !== "string" ||
    !opaqueTaskId.test(scope.taskId)
  )
    throw reviewStateError("REVIEW_SCOPE");
}

function validateOwner(owner: ReviewOwner): void {
  if (
    typeof owner.holder !== "string" ||
    owner.holder.length === 0 ||
    !Number.isSafeInteger(owner.fence) ||
    owner.fence < 1
  )
    throw reviewStateError("REVIEW_OWNERSHIP");
}

function readThreshold(value: unknown): ReviewLimits["tokens"] {
  if (value === undefined) return undefined;
  if (
    typeof value !== "object" ||
    value === null ||
    !("cap" in value) ||
    !("mode" in value) ||
    typeof value.cap !== "number" ||
    !validCount(value.cap) ||
    (value.mode !== "estimated" && value.mode !== "required")
  )
    throw reviewStateError("REVIEW_LIMITS");
  return { cap: value.cap, mode: value.mode };
}

function isReviewActor(value: unknown): boolean {
  return value === "author" || value === "reviewer";
}

function isReviewRoundCount(value: unknown): boolean {
  return value === 0 || value === 1;
}

function budgetLimits(value: ReviewLimits): ReviewLimits {
  const { deadlineMs, maxInFlight, maxCalls, maxRounds } = value;
  if (![deadlineMs, maxInFlight, maxCalls, maxRounds].every(validCount))
    throw reviewStateError("REVIEW_LIMITS");
  const tokens = readThreshold(value.tokens);
  const costMicros = readThreshold(value.costMicros);
  return {
    deadlineMs,
    maxInFlight,
    maxCalls,
    maxRounds,
    ...(tokens && { tokens }),
    ...(costMicros && { costMicros }),
  };
}

function authorBaseline(author: ReviewSpend): ReviewSpend {
  const { calls, rounds, knownTokens, estimatedCostMicros, callsWithoutTokens, callsWithoutCost } =
    author;
  if (
    ![calls, rounds, knownTokens, estimatedCostMicros, callsWithoutTokens, callsWithoutCost].every(
      validCount,
    ) ||
    callsWithoutTokens > calls ||
    callsWithoutCost > calls
  )
    throw reviewStateError("REVIEW_LIMITS");
  return { calls, rounds, knownTokens, estimatedCostMicros, callsWithoutTokens, callsWithoutCost };
}

function validatedMeasure(value: ReviewMeasurement): ReviewMeasurement {
  const { tokens, costMicros } = value;
  if ((tokens !== null && !validCount(tokens)) || (costMicros !== null && !validCount(costMicros)))
    throw reviewStateError("REVIEW_MEASUREMENT");
  return { tokens, costMicros };
}

function settledMeasure(settlement: ReviewSettlement): ReviewMeasurement {
  if (
    !["completed", "failed", "cancelled"].includes(settlement.outcome) ||
    typeof settlement.confirmed !== "boolean" ||
    (settlement.outcome === "completed" && !settlement.confirmed)
  )
    throw reviewStateError("REVIEW_RESERVATION");
  return validatedMeasure(settlement.measurement ?? { tokens: null, costMicros: null });
}

function mergeMeasure(previous: ReviewMeasurement, next: ReviewMeasurement): ReviewMeasurement {
  if (
    (previous.tokens !== null && next.tokens !== null && previous.tokens !== next.tokens) ||
    (previous.costMicros !== null &&
      next.costMicros !== null &&
      previous.costMicros !== next.costMicros)
  )
    throw reviewStateError("REVIEW_MEASUREMENT");
  return {
    tokens: previous.tokens ?? next.tokens,
    costMicros: previous.costMicros ?? next.costMicros,
  };
}

export class ReviewBudgetRepository {
  public constructor(
    private readonly database: Database.Database,
    private readonly clock: () => number = Date.now,
  ) {}

  private now(): number {
    const now = this.clock();
    if (!validCount(now)) throw reviewStateError("REVIEW_CLOCK");
    return now;
  }

  // BEGIN IMMEDIATE serializes all writes with acquisition, release and renew.
  // Sample the clock inside the transaction, including after a wait for SQLite.
  private write<T>(scope: ReviewScope, owner: ReviewOwner, mutate: () => T): T {
    validateScope(scope);
    validateOwner(owner);
    return this.database
      .transaction(() => {
        requireReviewOwner(this.database, scope.runId, owner, this.now());
        const result = mutate();
        requireReviewOwner(this.database, scope.runId, owner, this.now());
        return result;
      })
      .immediate();
  }

  public initialize(
    scope: ReviewScope,
    owner: ReviewOwner,
    limits: ReviewLimits,
    author: ReviewSpend,
    sharedOpeningTokens = 0,
  ): void {
    this.write(scope, owner, () => {
      const actual = budgetLimits(limits);
      const baseline = authorBaseline(author);
      if (!validCount(sharedOpeningTokens) || sharedOpeningTokens > baseline.knownTokens)
        throw reviewStateError("REVIEW_ACCOUNTING");
      const row = accountRow(this.database, scope);
      if (row) {
        if (
          !isDeepStrictEqual(rowLimits(row), actual) ||
          !isDeepStrictEqual(rowAuthor(row), baseline) ||
          count(row.shared_opening_tokens, "shared opening tokens") !== sharedOpeningTokens
        )
          throw reviewStateError("REVIEW_LIMITS");
        this.captureWorkflow(scope, row);
        return;
      }
      const workflow = workflowDebit(this.database, scope.runId);
      if (sharedOpeningTokens > workflow.tokens) throw reviewStateError("REVIEW_ACCOUNTING");
      this.database
        .prepare(
          `INSERT INTO workflow_review_accounts (
            run_id, task_id, deadline_ms, max_calls, max_rounds, max_in_flight,
            tokens_cap, tokens_mode, cost_cap, cost_mode, author_calls, author_rounds,
            author_tokens, author_cost, author_unmeasured, author_unpriced, workflow_tokens,
            workflow_cap, workflow_opening_tokens, shared_opening_tokens
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          scope.runId,
          scope.taskId,
          actual.deadlineMs,
          actual.maxCalls,
          actual.maxRounds,
          actual.maxInFlight,
          actual.tokens?.cap ?? null,
          actual.tokens?.mode ?? null,
          actual.costMicros?.cap ?? null,
          actual.costMicros?.mode ?? null,
          baseline.calls,
          baseline.rounds,
          baseline.knownTokens,
          baseline.estimatedCostMicros,
          baseline.callsWithoutTokens,
          baseline.callsWithoutCost,
          workflow.tokens,
          workflow.cap,
          workflow.tokens,
          sharedOpeningTokens,
        );
    });
  }

  public snapshot(scope: ReviewScope): ReviewBalance | null {
    validateScope(scope);
    return this.database.transaction(() => {
      const row = accountRow(this.database, scope);
      if (row === null) return null;
      return measureBalance(
        row,
        reservationRows(this.database, scope),
        liveFence(this.database, scope.runId, this.now()),
        workflowDebit(this.database, scope.runId),
      );
    })();
  }

  public measuredDenial(scope: ReviewScope): ReviewBudgetDenial | null {
    const balance = this.snapshot(scope);
    if (balance === null) throw reviewStateError("REVIEW_ACCOUNT");
    return measuredBalanceDenial(balance);
  }

  private captureWorkflow(scope: ReviewScope, row: AccountRow) {
    const workflow = workflowDebit(this.database, scope.runId);
    const cap = lowerCap(workflow.cap, optionalCount(row.workflow_cap, "stored workflow cap"));
    this.database
      .prepare(
        `UPDATE workflow_review_accounts
         SET workflow_tokens = MAX(workflow_tokens, ?), workflow_cap = ?
         WHERE run_id = ? AND task_id = ?
           AND (workflow_tokens < ? OR workflow_cap IS NOT ?)`,
      )
      .run(workflow.tokens, cap, scope.runId, scope.taskId, workflow.tokens, cap);
    return workflow;
  }

  private requireAccount(scope: ReviewScope): AccountRow {
    const row = accountRow(this.database, scope);
    if (row === null) throw reviewStateError("REVIEW_ACCOUNT");
    return row;
  }

  private storedReservation(
    scope: ReviewScope,
    owner: ReviewOwner,
    id: string,
  ): ReservationRow | null {
    const row = reservationRow(this.database, scope, id);
    if (row && row.fence !== BigInt(owner.fence)) throw reviewStateError("REVIEW_RESERVATION");
    return row;
  }

  /** The protected host attests the position of this exact measurement in the workflow ledger. */
  public confirmWorkflowAccounting(
    scope: ReviewScope,
    owner: ReviewOwner,
    id: string,
    accountedThrough: number,
  ): void {
    this.write(scope, owner, () => {
      const row = this.requireAccount(scope);
      const workflow = this.captureWorkflow(scope, row);
      attachWorkflowAccounting(
        this.database,
        scope,
        id,
        accountedThrough,
        count(row.workflow_opening_tokens, "opening workflow tokens"),
        workflow.tokens,
      );
    });
  }

  public reserve(
    scope: ReviewScope,
    owner: ReviewOwner,
    actor: ReviewActor,
    quote: ReviewQuote,
  ): ReviewAdmission {
    return this.write(scope, owner, () => {
      if (!isReviewActor(actor)) throw reviewStateError("REVIEW_RESERVATION");
      if (!isReviewRoundCount(quote.rounds) || (actor === "reviewer" && quote.rounds === 0))
        throw reviewStateError("REVIEW_MEASUREMENT");
      const safeQuote = { ...validatedMeasure(quote), rounds: quote.rounds };
      const row = this.requireAccount(scope);
      const workflow = this.captureWorkflow(scope, row);
      // A superseded reservation with no durable admission could never have
      // reached the executor. Admitted reservations survive all generations.
      this.database
        .prepare(
          `DELETE FROM workflow_review_reservations
           WHERE run_id = ? AND task_id = ? AND fence < ? AND sent = 0`,
        )
        .run(scope.runId, scope.taskId, owner.fence);
      const balance = measureBalance(
        row,
        reservationRows(this.database, scope),
        owner.fence,
        workflow,
      );
      const denial = balanceDenial(balance, safeQuote, this.now());
      if (denial !== null) return { denial };
      const id = randomUUID();
      this.database
        .prepare(
          `INSERT INTO workflow_review_reservations (
             run_id, task_id, id, fence, actor, rounds, quoted_tokens, quoted_cost
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          scope.runId,
          scope.taskId,
          id,
          owner.fence,
          actor,
          safeQuote.rounds,
          safeQuote.tokens,
          safeQuote.costMicros,
        );
      return { id };
    });
  }

  /** The host may perform the external effect only after this transaction commits. */
  public send(scope: ReviewScope, owner: ReviewOwner, id: string): ReviewBudgetDenial | null {
    try {
      return this.write(scope, owner, () => {
        const reservation = this.storedReservation(scope, owner, id);
        if (!reservation || reservation.sent !== 0n) throw reviewStateError("REVIEW_RESERVATION");
        const row = this.requireAccount(scope);
        const workflow = this.captureWorkflow(scope, row);
        const balance = measureBalance(
          row,
          reservationRows(this.database, scope),
          owner.fence,
          workflow,
          id,
        );
        const denial = balanceDenial(balance, quoteOf(reservation), this.now());
        if (denial !== null) return denial;
        this.database
          .prepare(
            `UPDATE workflow_review_reservations SET sent = 1
             WHERE run_id = ? AND task_id = ? AND id = ?`,
          )
          .run(scope.runId, scope.taskId, id);
        if (this.now() >= balance.limits.deadlineMs) throw timeoutRollback;
        return null;
      });
    } catch (error) {
      if (error === timeoutRollback) return "timeout";
      throw error;
    }
  }

  public refuse(scope: ReviewScope, owner: ReviewOwner, id: string): boolean {
    return this.write(scope, owner, () => {
      const reservation = this.storedReservation(scope, owner, id);
      if (reservation === null) return false;
      if (reservation.sent !== 0n) throw reviewStateError("REVIEW_RESERVATION");
      this.database
        .prepare(
          "DELETE FROM workflow_review_reservations WHERE run_id = ? AND task_id = ? AND id = ?",
        )
        .run(scope.runId, scope.taskId, id);
      return true;
    });
  }

  private admitted(scope: ReviewScope, owner: ReviewOwner, id: string): ReservationRow {
    const reservation = this.storedReservation(scope, owner, id);
    if (!reservation || reservation.sent !== 1n) throw reviewStateError("REVIEW_RESERVATION");
    return reservation;
  }

  /** Call when the executor can attest that the external attempt occurred. */
  public confirmSend(scope: ReviewScope, owner: ReviewOwner, id: string): void {
    this.write(scope, owner, () => {
      const reservation = this.admitted(scope, owner, id);
      if (reservation.send_confirmed === 1n) return;
      this.database
        .prepare(
          `UPDATE workflow_review_reservations SET send_confirmed = 1
           WHERE run_id = ? AND task_id = ? AND id = ?`,
        )
        .run(scope.runId, scope.taskId, id);
    });
  }

  /** Persist authoritative per-call totals as soon as known, before waiting for closure. */
  public recordMeasurement(
    scope: ReviewScope,
    owner: ReviewOwner,
    id: string,
    measurement: ReviewMeasurement,
  ): void {
    this.write(scope, owner, () => {
      const reservation = this.admitted(scope, owner, id);
      const previous = measurementOf(reservation);
      const measured = mergeMeasure(previous, validatedMeasure(measurement));
      if (isDeepStrictEqual(previous, measured)) return;
      this.database
        .prepare(
          `UPDATE workflow_review_reservations SET send_confirmed = 1,
             measured_tokens = ?, measured_cost = ?
           WHERE run_id = ? AND task_id = ? AND id = ?`,
        )
        .run(measured.tokens, measured.costMicros, scope.runId, scope.taskId, id);
    });
  }

  public settle(
    scope: ReviewScope,
    owner: ReviewOwner,
    id: string,
    settlement: ReviewSettlement,
  ): void {
    this.write(scope, owner, () => {
      const reservation = this.admitted(scope, owner, id);
      const previous = measurementOf(reservation);
      const measured = mergeMeasure(previous, settledMeasure(settlement));
      const confirmed = settlement.confirmed ? 1n : 0n;
      if (reservation.outcome !== null) {
        if (
          reservation.outcome !== settlement.outcome ||
          reservation.confirmed !== confirmed ||
          !isDeepStrictEqual(previous, measured)
        )
          throw reviewStateError("REVIEW_RESERVATION");
        return;
      }
      this.database
        .prepare(
          `UPDATE workflow_review_reservations SET outcome = ?, confirmed = ?,
             send_confirmed = MAX(send_confirmed, ?), measured_tokens = ?, measured_cost = ?
           WHERE run_id = ? AND task_id = ? AND id = ?`,
        )
        .run(
          settlement.outcome,
          confirmed,
          settlement.outcome === "completed" ||
            measured.tokens !== null ||
            measured.costMicros !== null
            ? 1
            : 0,
          measured.tokens,
          measured.costMicros,
          scope.runId,
          scope.taskId,
          id,
        );
    });
  }
}
