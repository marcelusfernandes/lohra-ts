import { authorizeCandidate } from "./candidate-comparison.js";
import { pinReviewSource } from "./candidate-control.js";
import { CandidateError } from "./candidate-policy.js";
import {
  deny,
  ReviewRefusal,
  type Comparison,
  type TaskAuthorization,
  type TaskReviewer,
  type TaskReviewResult,
} from "./task-contract.js";
import { admit } from "./task-delivery.js";
import { requestOpinion } from "./task-opinion.js";
import { material } from "./task-view.js";

export type {
  TaskAuthorization,
  TaskReviewer,
  TaskReviewView,
  TaskReviewResult,
} from "./task-contract.js";

export function insufficientTaskReview(
  reason: TaskReviewResult["reason"],
  cleanupFailed = false,
): TaskReviewResult {
  return {
    version: null,
    verdict: null,
    mandatory: "unverified",
    opinion: null,
    finding: "insufficient",
    reason,
    cleanupFailed,
  };
}

async function compare(
  plan: ReturnType<typeof admit>,
  job: Comparison,
  review: TaskReviewer,
  bindProof: ((verify: () => void) => void) | undefined,
  verifySource: ReturnType<typeof pinReviewSource> | undefined,
): Promise<TaskReviewResult> {
  const present = material(plan, job);
  plan.verify();
  const proof = await job.run();
  if (proof.verdict === "inconclusive") {
    const cleanupFailed = proof.base.gap === "cleanup" || proof.candidate.gap === "cleanup";
    return { ...insufficientTaskReview("proof", cleanupFailed), verdict: "inconclusive" };
  }
  function verify() {
    plan.verify();
    verifySource?.(proof.inputs);
  }
  async function current() {
    if ((await job.verify()) !== proof) deny("stale");
    verify();
  }
  const view = present(proof);
  const { timeoutMs, comparison } = plan.auth;
  await current();
  bindProof?.(verify);
  const opinion = await requestOpinion(view, proof, review, timeoutMs, comparison.signal);
  await current();
  return {
    version: view.version,
    verdict: proof.verdict,
    mandatory: proof.candidate.status === "passed" ? "passed" : "failed",
    ...opinion,
    cleanupFailed: false,
  };
}

// A comparação e as cópias pertencem exclusivamente a esta chamada.
export async function reviewTask(
  input: TaskAuthorization,
  review: TaskReviewer,
  bindProof?: (verify: () => void) => void,
): Promise<TaskReviewResult> {
  let job: Comparison | undefined;
  let result: TaskReviewResult;
  let signal: AbortSignal | undefined;
  try {
    if (typeof review !== "function") deny("authorization");
    const plan = admit(input);
    signal = plan.auth.comparison.signal;
    // A M06 reconfere a autorização viva inclusive depois das sondas no Mac.
    const verifySource = bindProof ? pinReviewSource(input.comparison) : undefined;
    job = await authorizeCandidate(input.comparison);
    result = await compare(plan, job, review, bindProof, verifySource);
  } catch (error) {
    const reason = signal?.aborted
      ? "cancelled"
      : error instanceof ReviewRefusal
        ? error.reason
        : job
          ? "stale"
          : "authorization";
    result = insufficientTaskReview(reason, error instanceof CandidateError && error.cleanupFailed);
  } finally {
    if (job) {
      try {
        await job.cleanup();
      } catch {
        result = insufficientTaskReview("cleanup", true);
      }
    }
  }
  if (signal?.aborted) result = insufficientTaskReview("cancelled", result.cleanupFailed);
  return Object.freeze(result);
}
