import { ProviderCallFailed, type NormalizedResponse, type Usage } from "../transports/index.js";
import { ConversationTurnFailedError } from "./errors.js";
import type { ExecutedToolCall } from "./types.js";

// Só a resposta já medida e recusada pelo runtime autoriza o chat a
// registrar esse consumo. Um erro HTTP com o mesmo texto não é equivalente.
class InterruptedResponse extends ConversationTurnFailedError {}

export function isInterruptedResponse(error: unknown): error is ConversationTurnFailedError {
  return error instanceof InterruptedResponse;
}

export function responseInterruption(
  sessionId: string,
  response: NormalizedResponse,
  apiCalls: number,
  usageTotal: Usage | null,
  toolCalls: readonly ExecutedToolCall[],
): ConversationTurnFailedError | null {
  const reason = response.finishReason;
  if (reason !== "content_filter" && !(reason === "length" && response.toolCalls.length > 0))
    return null;
  const message =
    reason === "content_filter"
      ? "provider refused the response (content_filter)"
      : "provider truncated tool calls (length)";
  const cause = new ProviderCallFailed(message, { code: reason });
  return new InterruptedResponse(sessionId, message, cause, { apiCalls, usageTotal, toolCalls });
}
