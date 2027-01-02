import { performance } from "node:perf_hooks";

import type { ReviewAttemptBudget, ReviewBudgetDenial } from "../review/budget-isolated.js";
import { costMicros, estimateReview, reviewRequest, routeClient } from "../review/invoke-codex.js";
import type { ReviewRoute } from "../review/invoke-codex.js";
import { reviewOpinion, reviewView } from "../review/invoke-wire.js";
import type { TaskReviewer, TaskReviewView } from "../review/task-contract.js";
import { opinionTiming } from "../review/task-opinion.js";
import type { NormalizedResponse } from "../transports/types.js";

export { createCodexReviewRoute } from "../review/invoke-codex.js";
export type { ReviewCredentials, ReviewRoute } from "../review/invoke-codex.js";

export type ReviewReason =
  | ReviewBudgetDenial
  | "authorization"
  | "unavailable"
  | "cancelled"
  | "invalid"
  | "transport"
  | "tools"
  | "refused"
  | "truncated"
  | "cleanup"
  | "account";

interface ReviewOutcome {
  readonly reason: ReviewReason | null;
  readonly sent: boolean;
  readonly cleanupFailed: boolean;
}

export interface ReviewAttempt {
  readonly reviewer: TaskReviewer;
  outcome(): ReviewOutcome | null;
  settled(): Promise<ReviewOutcome> | null;
}

interface ReviewOptions {
  readonly budget: ReviewAttemptBudget;
  readonly route: ReviewRoute | null;
  readonly canSend: () => unknown;
  readonly timeoutMs: number;
}

function authorized(canSend: () => unknown): boolean {
  try {
    return canSend() === true;
  } catch {
    return false;
  }
}

const cleanupMs = 500;

function signalInterruption(signal: AbortSignal): "timeout" | "cancelled" | null {
  if (!signal.aborted) return null;
  return opinionTiming(signal)?.abortReason ?? "cancelled";
}

function interruption(parent: AbortSignal, deadline: number) {
  const controller = new AbortController();
  let reason: "timeout" | "cancelled" | null = null;
  let complete: ReturnType<typeof setTimeout> | undefined;
  let release!: () => void;
  const forced = new Promise<undefined>((resolve) => {
    release = () => {
      resolve(undefined);
    };
  });
  function stop(next: NonNullable<typeof reason>) {
    if (reason !== null) return;
    reason = next;
    // A razão do processo que solicitou a revisão pode conter texto privado.
    controller.abort();
    complete = setTimeout(release, cleanupMs);
  }
  function cancel() {
    stop(signalInterruption(parent) ?? "cancelled");
  }
  function check() {
    if (parent.aborted) cancel();
    else if (performance.now() >= deadline) stop("timeout");
    return reason;
  }
  const timer = setTimeout(
    () => {
      stop("timeout");
    },
    Math.ceil(deadline - performance.now()),
  );
  parent.addEventListener("abort", cancel, { once: true });
  return {
    check,
    forced,
    signal: controller.signal,
    close() {
      clearTimeout(timer);
      clearTimeout(complete);
      parent.removeEventListener("abort", cancel);
    },
  };
}

function finishReason(response: NormalizedResponse): ReviewReason | null {
  if (response.finishReason === "content_filter") return "refused";
  if (response.finishReason === "length") return "truncated";
  if (response.finishReason === "tool_calls" || response.toolCalls.length > 0) return "tools";
  return response.finishReason === "stop" ? null : "invalid";
}

function refused(reason: ReviewReason) {
  return { reason, sent: false, cleanupFailed: false, opinion: undefined };
}

async function runReview(options: ReviewOptions, input: TaskReviewView, signal: AbortSignal) {
  const { budget, route, canSend, timeoutMs } = options;
  const started = performance.now();
  const validTimeout = Number.isSafeInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 60_000;
  const deadline = Math.min(
    validTimeout ? started + timeoutMs : Infinity,
    opinionTiming(signal)?.deadline ?? Infinity,
  );
  const blocked = () =>
    signalInterruption(signal) ?? (performance.now() >= deadline ? "timeout" : null);
  const initial = blocked();
  if (initial) return refused(initial);
  const allowed = authorized(canSend);
  // A primeira consulta também ocupa tempo, mesmo sem ceder ao timer.
  const afterAuthorization = blocked();
  if (afterAuthorization) return refused(afterAuthorization);
  if (!allowed) return refused("authorization");
  const build = routeClient(route);
  if (!route || !build) return refused("unavailable");
  if (!validTimeout) return refused("timeout");

  let view: TaskReviewView;
  try {
    view = reviewView(input);
  } catch {
    return refused("invalid");
  }

  const body = reviewRequest(route.model, JSON.stringify(view));
  const quote = {
    rounds: 1 as const,
    ...estimateReview(route.model, Buffer.byteLength(JSON.stringify(body))),
  };
  const beforeReservation = blocked();
  if (beforeReservation) return refused(beforeReservation);
  const denial = budget.denial(quote);
  if (denial) return refused(denial);
  const reservation = budget.reserve(quote);
  if (!reservation) return refused(budget.denial(quote) ?? "budget");

  const stop = interruption(signal, Math.min(deadline, performance.now() + budget.remainingMs()));
  let pending: ReturnType<typeof build.open> | undefined;
  let sent = false;
  let cleanupFailed = false;
  let accountFailed = false;
  let reason: ReviewReason | null = null;
  let decision: NormalizedResponse | null | undefined;
  const status = { veto: false };
  try {
    const beforeOpen = stop.check();
    if (beforeOpen) return refused(beforeOpen);
    pending = build.open(reservation, () => {
      if (stop.check()) return false;
      status.veto = !authorized(canSend);
      // Uma consulta síncrona pode ultrapassar o prazo antes que o timer rode.
      return stop.check() === null && !status.veto;
    });
    decision = await Promise.race([
      pending.client.create(body, stop.signal).catch(() => null),
      stop.forced,
    ]);
    reason = stop.check() ?? (decision ? finishReason(decision) : "transport");
  } catch {
    reason = stop.check() ?? (pending ? "transport" : "unavailable");
  } finally {
    const measure = () => {
      const usage = pending?.usage() ?? null;
      return {
        tokens:
          usage === null ? null : usage.inputTokens + usage.cacheReadTokens + usage.outputTokens,
        costMicros: costMicros(route.model, usage),
      };
    };
    try {
      if (pending) {
        // Grave o que já é conhecido antes de aguardar confirmação física.
        sent = pending.sent();
        try {
          if (sent) reservation.observe?.(measure());
        } catch {
          accountFailed = true;
        }
        const closed = await Promise.race([pending.close(), stop.forced]);
        cleanupFailed = closed !== true;
      }
      reason = stop.check() ?? (status.veto ? "authorization" : reason);
      if (!sent && reason === "transport") reason = budget.denial(quote) ?? "budget";
      try {
        reservation.finish(
          measure(),
          !cleanupFailed,
          reason === "cancelled" ? "cancelled" : reason || cleanupFailed ? "failed" : "completed",
        );
      } catch {
        accountFailed = true;
      }
    } finally {
      stop.close();
    }
  }
  reason ??= cleanupFailed ? "cleanup" : accountFailed ? "account" : budget.measuredDenial();
  if (reason === null && decision) {
    try {
      return { sent, cleanupFailed, reason, opinion: reviewOpinion(decision.content, view) };
    } catch {
      reason = "invalid";
    }
  }
  return { sent, cleanupFailed, reason, opinion: undefined };
}

export function createIsolatedReview(options: ReviewOptions): ReviewAttempt {
  const parameters = { ...options };
  let settled: Promise<ReviewOutcome> | null = null;
  let last: ReviewOutcome | null = null;
  return Object.freeze({
    async reviewer(view: TaskReviewView, signal: AbortSignal): Promise<unknown> {
      if (settled) throw new Error("REVIEW_REFUSED");
      const attempt = runReview(parameters, view, signal);
      let opinion: unknown;
      settled = attempt.then(({ opinion: value, ...status }) => {
        opinion = value;
        last = Object.freeze(status);
        return last;
      });
      if ((await settled).reason !== null) throw new Error("REVIEW_REFUSED");
      return opinion;
    },
    outcome: () => last,
    settled: () => settled,
  });
}
