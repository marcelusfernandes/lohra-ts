import type Database from "better-sqlite3";
import type { ReviewLimits, ReviewQuote } from "../review/budget-isolated.js";
import type { TaskAuthorization, TaskReviewResult } from "../review/task-contract.js";
import type { ReviewRoute } from "../orchestration/review-isolated.js";
import type {
  ReviewAdmission,
  ReviewBalance,
  ReviewOwner,
  ReviewSettlement,
} from "../state/review-budget.js";

interface WorkflowReviewAccountOptions {
  readonly database: Database.Database;
  readonly runId: string;
  readonly node: string;
  readonly owner: ReviewOwner;
}

export interface WorkflowReviewAccount {
  initialize(limits: ReviewLimits): void;
  balance(): ReviewBalance | null;
  reserveAuthor(quote: ReviewQuote): ReviewAdmission;
  sendAuthor(id: string): string | null;
  settleAuthor(id: string, settlement: ReviewSettlement): void;
  confirmAuthorDebit(id: string, accountedThrough: number): void;
}

export type WorkflowReviewAuthorization = Omit<TaskAuthorization, "readRun">;
export interface WorkflowReviewOptions {
  readonly account: WorkflowReviewAccount;
  readonly authorization: WorkflowReviewAuthorization;
  readonly isAuthorized: () => boolean;
  readonly route: ReviewRoute | null;
}

export interface WorkflowReviewAssessment {
  readonly verified: boolean;
  readonly proof: TaskReviewResult;
  readonly limitation: string | null;
  readonly cleanupFailed: boolean;
  readonly balance: ReviewBalance | null;
}

export function openWorkflowReviewAccount(
  _options: WorkflowReviewAccountOptions,
): WorkflowReviewAccount {
  throw new Error("not implemented: workflow review account");
}

export function reviewWorkflowDelivery<T>(
  _delivery: T,
  _options?: WorkflowReviewOptions,
): Promise<{ readonly delivery: T; readonly assess?: () => WorkflowReviewAssessment }> {
  throw new Error("not implemented: workflow delivery review");
}
