import type { NormalizedResponse, Usage } from "../transports/index.js";
import type { ConversationTurnFailedError } from "./errors.js";
import type { ExecutedToolCall } from "./types.js";

export function responseInterruption(
  _sessionId: string,
  _response: NormalizedResponse,
  _apiCalls: number,
  _usageTotal: Usage | null,
  _tools: readonly ExecutedToolCall[],
): ConversationTurnFailedError | null {
  throw new Error("not implemented: responseInterruption");
}

export function isInterruptedResponse(_error: unknown): _error is ConversationTurnFailedError {
  throw new Error("not implemented: isInterruptedResponse");
}
