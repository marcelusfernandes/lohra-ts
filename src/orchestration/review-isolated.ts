import type { ChatHttpPort } from "../transports/types.js";
import type { ReviewBudget } from "../review/budget-isolated.js";
import type { TaskReviewer } from "../review/task-contract.js";

export interface ReviewRoute {
  readonly model: string;
}

export interface ReviewCredentials {
  readonly baseUrl: string;
  readonly token: string;
  readonly accountId: string | null;
}

export function createCodexReviewRoute(
  _model: string,
  _credentials: ReviewCredentials | null,
  _createHttp?: () => ChatHttpPort,
): ReviewRoute | null {
  throw new Error("not implemented: createCodexReviewRoute");
}

export interface ReviewAttempt {
  readonly reviewer: TaskReviewer;
  outcome(): {
    readonly reason: string | null;
    readonly sent: boolean;
    readonly cleanupFailed: boolean;
  } | null;
}

export function createIsolatedReview(options: {
  readonly budget: ReviewBudget;
  readonly route: ReviewRoute | null;
  readonly canSend: () => boolean;
  readonly timeoutMs: number;
}): ReviewAttempt {
  void options;
  throw new Error("not implemented: createIsolatedReview");
}
