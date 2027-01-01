import { ContinuationDenied } from "../conversation/errors.js";
import {
  classifyProviderError,
  ProviderCallFailed,
  RateLimitError,
  ResponseTooLargeError,
  StreamAbortedError,
} from "../transports/errors.js";

// Only codes recognized by classifyProviderError, never a free-form value.
const diagnosticCodes = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "ETIMEDOUT",
  "insufficient_quota",
  "quota_exceeded",
  "rate_limit_exceeded",
  "usage_limit_reached",
]);

// The first failure after reserveWrite can itself become an operator notice
// on the next turn. Drop provider text before that notice is persisted.
export function privateProviderFailure(error: unknown, signal: AbortSignal): Error {
  // Match ConversationRuntime.isAbortOf. A concurrent HTTP failure is still
  // a provider error, even when the signal has just been aborted.
  if (
    ContinuationDenied.is(error) ||
    error instanceof ResponseTooLargeError ||
    // This class replaces both message and payload with a fixed local hint.
    (error instanceof ProviderCallFailed && error.toolChoiceUnsupported) ||
    (signal.aborted &&
      error instanceof Error &&
      (error instanceof StreamAbortedError ||
        error.name === "AbortError" ||
        error.cause === signal.reason))
  )
    return error;
  // NativeChatHttpPort signals its own deadline with a fixed local error.
  // A remote 4xx with the same text still carries an untrusted HTTP payload.
  if (
    error instanceof Error &&
    !(error instanceof ProviderCallFailed) &&
    error.message === "REQUEST_TIMEOUT"
  )
    return new Error("REQUEST_TIMEOUT");
  const statusCode = error instanceof ProviderCallFailed ? error.statusCode : undefined;
  const kind = classifyProviderError(error) ?? "unknown";
  const code =
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    diagnosticCodes.has(error.code)
      ? error.code
      : undefined;
  const detail = [kind, statusCode ? "HTTP " + String(statusCode) : null, code]
    .filter(Boolean)
    .join(", ");
  const message = `CHAT_EFFECT_PROVIDER_FAILED (${detail})`;
  if (error instanceof RateLimitError) return new RateLimitError(message);
  // The notices port classifies HTTP and network faults on the cause.
  return Object.assign(new Error(message), { statusCode, code });
}
