import { setTimeout } from "node:timers/promises";

import type { CliIo } from "../cli.js";
import {
  reserveLocalChatSupervisionAttempt,
  type LocalSupervisionAttempt,
} from "../state/chat-supervision-budget.js";
import { SupervisionError } from "../state/chat-supervision-profile.js";
import type { ChatSupervisionSelection } from "../state/chat-supervision.js";
import { localRecoveryCheck } from "./chat-recovery-local.js";

export const maxWaitMs = 30_000;
const confirmationWindowMs = 5_000;

interface Options {
  readonly revision: string | null;
  readonly source: string;
  readonly waitMs: number;
  readonly json: boolean;
}

function fault(error: unknown) {
  return error instanceof SupervisionError ? error.message : "CHAT_SUPERVISION_STATE";
}

function nextStep(error: string): string {
  switch (error) {
    case "CHAT_SUPERVISION_DECISION":
    case "CHAT_SUPERVISION_BUDGET":
    case "CHAT_SUPERVISION_LOCAL_DEADLINE":
    case "CHAT_SESSION_BUSY":
      return "Inspect the current decision, limits and session ownership with lohra supervise status.";
    case "CHAT_SUPERVISION_LOCAL_INTERRUPTED":
      return "Inspect the pending result before deciding how to continue.";
    default:
      return "Keep the pending effect and use manual recovery to check what remains.";
  }
}

export async function runLocalSupervision(
  environment: Readonly<Record<string, string | undefined>>,
  scope: ChatSupervisionSelection & { readonly reference: string },
  { revision, source, waitMs, json }: Options,
  io: CliIo,
): Promise<0 | 1> {
  const duration = waitMs + confirmationWindowMs;
  const stopAt = Date.now() + duration;
  const monotonicStop = performance.now() + duration;
  const cancel = new AbortController();
  const onInterrupt = () => {
    cancel.abort();
  };
  const remainingMs = (deadlineMs: number) =>
    Math.min(Math.min(stopAt, deadlineMs) - Date.now(), monotonicStop - performance.now());
  const checkTime = (deadlineMs: number) => {
    if (cancel.signal.aborted) throw new SupervisionError("LOCAL_INTERRUPTED");
    if (remainingMs(deadlineMs) <= 0) throw new SupervisionError("LOCAL_DEADLINE");
  };
  let attempt: LocalSupervisionAttempt | undefined;
  let error: string | undefined;
  let cleanupError: string | undefined;
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onInterrupt);
  try {
    if (revision === null) throw new SupervisionError("DECISION");
    const verify = localRecoveryCheck(scope, source, checkTime);
    attempt = reserveLocalChatSupervisionAttempt(environment, scope, revision, verify, {
      remainingMs,
      check: checkTime,
    });
    if (waitMs > 0) {
      const deadlineMs = attempt.ready();
      checkTime(deadlineMs);
      const wait = Math.min(waitMs, deadlineMs - Date.now(), stopAt - Date.now());
      await setTimeout(wait, undefined, { signal: cancel.signal });
      checkTime(deadlineMs);
      if (wait < waitMs) throw new SupervisionError("LOCAL_DEADLINE");
    }
    await attempt.complete();
  } catch (cause) {
    error = cancel.signal.aborted ? "CHAT_SUPERVISION_LOCAL_INTERRUPTED" : fault(cause);
    try {
      await attempt?.abort(cancel.signal.aborted);
    } catch (failure) {
      cleanupError = fault(failure);
    }
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onInterrupt);
    try {
      attempt?.close();
    } catch (failure) {
      cleanupError ??= fault(failure);
    }
  }

  if (json)
    io.stdout(
      JSON.stringify({
        mode: "automatic_local",
        outcome: error ? "local_result_pending" : "local_result_confirmed",
        ...(attempt ? { attempt: attempt.id } : {}),
        api_calls: 0,
        tool_calls: [],
        ...(error ? { error, next_step: nextStep(error) } : {}),
        ...(cleanupError ? { cleanup_error: cleanupError } : {}),
      }) + "\n",
    );
  if (error) {
    io.stderr(error + "\n");
    if (!json) io.stderr(nextStep(error) + "\n");
  }
  if (cleanupError) io.stderr("Supervision cleanup: " + cleanupError + "\n");
  if (error || cleanupError) return 1;
  if (!json)
    io.stdout("Local result confirmed by supervision. No provider calls or new artifact writes.\n");
  return 0;
}
