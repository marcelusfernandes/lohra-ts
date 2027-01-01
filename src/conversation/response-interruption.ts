import { ProviderCallFailed, type NormalizedResponse, type Usage } from "../transports/index.js";
import { ConversationTurnFailedError } from "./errors.js";
import type { ExecutedToolCall } from "./types.js";

// Só a resposta já medida e recusada pelo runtime autoriza o chat a
// registrar esse consumo. Um erro HTTP com o mesmo texto não é equivalente.
// A causa da falha do resumo pode ser um Proxy. A consulta por identidade
// não acessa suas propriedades nem percorre a cadeia de protótipos.
const interruptions = new WeakSet<object>();

export function isInterruptedResponse(error: unknown): error is ConversationTurnFailedError {
  return typeof error === "object" && error !== null && interruptions.has(error);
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
  const error = new ConversationTurnFailedError(sessionId, message, cause, {
    apiCalls,
    usageTotal,
    toolCalls,
  });
  interruptions.add(error);
  return error;
}
