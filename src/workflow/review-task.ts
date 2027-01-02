import { isDeepStrictEqual } from "node:util";

import {
  createIsolatedReview,
  type ReviewReason,
  type ReviewRoute,
} from "../orchestration/review-isolated.js";
import {
  deny,
  record,
  ReviewRefusal,
  type TaskAuthorization,
  type TaskReviewResult,
} from "../review/task-contract.js";
import { insufficientTaskReview, reviewTask } from "../review/task-review.js";
import { DurableReviewAttempt } from "../state/review-attempt-budget.js";
import type { ReviewBalance } from "../state/review-budget.js";
import { reviewAccountBinding, type WorkflowReviewAccount } from "./review-account.js";

export { openWorkflowReviewAccount } from "./review-account.js";

export type WorkflowReviewAuthorization = Omit<TaskAuthorization, "readRun">;
export interface WorkflowReviewOptions {
  readonly account: WorkflowReviewAccount;
  readonly authorization: WorkflowReviewAuthorization;
  readonly isAuthorized: () => unknown;
  readonly route: ReviewRoute | null;
}

type Limitation = NonNullable<TaskReviewResult["reason"]> | ReviewReason | "account";
export interface WorkflowReviewAssessment {
  readonly verified: boolean;
  readonly proof: TaskReviewResult;
  readonly limitation: Limitation | null;
  readonly cleanupFailed: boolean;
  readonly balance: ReviewBalance | null;
}

const authorizationFields: readonly (keyof WorkflowReviewAuthorization)[] = [
  "request",
  "path",
  "node",
  "runId",
  "checksum",
  "reference",
  "comparison",
  "effects",
  "timeoutMs",
];

function voidAssessment(
  limitation: Limitation,
  balance: ReviewBalance | null,
  proof = insufficientTaskReview("authorization"),
  cleanupFailed = proof.cleanupFailed,
): WorkflowReviewAssessment {
  return Object.freeze({ verified: false, proof, limitation, balance, cleanupFailed });
}

function privateReason(error: unknown): NonNullable<TaskReviewResult["reason"]> | "account" {
  return error instanceof ReviewRefusal ? error.reason : "account";
}

// Só o host pode solicitar esta composição. O valor da entrega original é
// preservado, e o parecer só é utilizável pela leitura que refaz as verificações.
export async function reviewWorkflowDelivery<T>(
  delivery: T,
  options?: WorkflowReviewOptions,
): Promise<{ readonly delivery: T; readonly assess?: () => WorkflowReviewAssessment }> {
  if (!options) return { delivery };
  const granted = options;
  const { account, authorization, route, isAuthorized } = granted;
  const binding = reviewAccountBinding(account);
  if (
    !binding ||
    !record(authorization, authorizationFields) ||
    authorization.runId !== binding.scope.runId ||
    authorization.node !== binding.node
  ) {
    return { delivery, assess: () => voidAssessment("authorization", null) };
  }

  const { repository, workflow, scope, owner } = binding;
  const { comparison } = authorization;
  const input: TaskAuthorization = {
    ...authorization,
    readRun: () => workflow.getRunState(scope.runId),
  };
  // A fotografia do pedido mantém a autorização de cima vinculada à que a
  // comparação verifica, mesmo se o objeto do host for alterado depois.
  const captured = { ...authorization };
  function checkAuthorization() {
    if (comparison.signal?.aborted) deny("cancelled");
    if (
      granted.account !== account ||
      granted.route !== route ||
      granted.isAuthorized !== isAuthorized ||
      granted.authorization !== authorization ||
      !record(authorization, authorizationFields) ||
      !isDeepStrictEqual(captured, authorization) ||
      isAuthorized() !== true
    )
      deny("authorization");
  }

  let proof: TaskReviewResult;
  let verify: (() => void) | undefined;
  let balance: ReviewBalance | null = null;
  let budget: DurableReviewAttempt | undefined;
  let reason: Limitation | null = null;
  let cleanupFailed = false;
  try {
    checkAuthorization();
    balance = repository.snapshot(scope);
    if (!balance) return { delivery, assess: () => voidAssessment("account", null) };
    budget = new DurableReviewAttempt(repository, scope, owner, balance.limits.deadlineMs);
    reason = budget.remainingMs() === 0 ? "timeout" : budget.measuredDenial();
    if (reason) {
      const denied = reason;
      return {
        delivery,
        assess: () =>
          voidAssessment(
            denied,
            balance,
            insufficientTaskReview(denied === "timeout" ? "timeout" : "proof"),
          ),
      };
    }
    const attempt = createIsolatedReview({
      route,
      budget,
      timeoutMs: input.timeoutMs,
      canSend: () => {
        checkAuthorization();
        if (!verify) return false;
        verify();
        return true;
      },
    });
    proof = await reviewTask(input, attempt.reviewer, (check) => {
      verify = check;
    });
    const outcome = await attempt.settled();
    cleanupFailed = proof.cleanupFailed || outcome?.cleanupFailed === true;
    reason = proof.reason === "reviewer" ? (outcome?.reason ?? proof.reason) : proof.reason;
  } catch (error) {
    reason = privateReason(error);
    proof = insufficientTaskReview(reason === "account" ? "authorization" : reason);
  }

  let invalidated: Limitation | null = null;
  function assess(): WorkflowReviewAssessment {
    try {
      balance = repository.snapshot(scope);
      if (invalidated) return stale(invalidated);
      if (proof.version === null || !verify || !budget)
        return voidAssessment(reason ?? "proof", balance, proof, cleanupFailed);
      checkAuthorization();
      verify();
      if (cleanupFailed || reason)
        return voidAssessment(reason ?? "cleanup", balance, proof, cleanupFailed);
      const denial = budget.decision();
      if (denial === "pending")
        return voidAssessment("unverifiable", balance, insufficientTaskReview("effect"));
      if (denial) return stale(denial);
      const verified = proof.mandatory === "passed" && proof.opinion === "approve";
      return Object.freeze({
        verified,
        proof,
        limitation: verified ? null : "proof",
        cleanupFailed,
        balance,
      });
    } catch (error) {
      return stale(error instanceof ReviewRefusal ? error.reason : "stale");
    }
  }
  function stale(limit: Limitation): WorkflowReviewAssessment {
    invalidated = limit;
    const code =
      limit === "cancelled" || limit === "timeout" || limit === "authorization" ? limit : "stale";
    return voidAssessment(
      limit,
      balance,
      insufficientTaskReview(code, cleanupFailed),
      cleanupFailed,
    );
  }
  assess();
  return { delivery, assess };
}
