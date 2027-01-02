import { JsonFloat } from "../serialization/json-numbers.js";
import type { ErrorKind } from "./error-kinds.js";
import type { NormalizedResponse, PartialStream, StreamCallbacks, Usage } from "./types.js";

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

const quotaCodes = new Set([
  "insufficient_quota",
  "quota_exceeded",
  "rate_limit_exceeded",
  "usage_limit_reached",
]);

// Códigos de erro Node (ErrnoException) de falha de conexão — chegam como
// `Error` crua, nunca embrulhados em `ProviderCallFailed`
// (`client.ts` rethrows uma instância de `Error` como está; só um valor
// não-`Error` vira `ProviderCallFailed`). A checagem é estrutural
// (`.code`), igual ao gatilho de quota já existente, não presa a
// `instanceof ProviderCallFailed`.
const networkFaultCodes = new Set(["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "ECONNRESET"]);

/** Bytes read through the crossing chunk, before JSON/SSE parsing. This
 * lower bound says nothing about final text length, tokens or provider intent. */
export class ResponseTooLargeError extends Error {
  readonly code = "RESPONSE_TOO_LARGE";
  readonly phase = "response_body";

  constructor(
    readonly limitBytes: number,
    readonly observedBytesAtLeast: number,
  ) {
    super("RESPONSE_TOO_LARGE");
  }
}

export class RateLimitError extends Error {
  override readonly name = "RateLimitError";
}

// A observação precisa reconhecer o erro sem percorrer protótipos nem
// aceitar uma imitação pelo nome. A marca não retém o erro ou o fluxo.
const streamAborts = new WeakSet<object>();

export function isStreamAbortedError(error: object): boolean {
  return streamAborts.has(error);
}

/** ADR 0005: an in-flight stream torn down by an `AbortSignal` carries
 * whatever the caller already saw through its callbacks (`partial`) instead
 * of discarding it with the connection. `partialBody` is the raw bytes the
 * transport captured before tear-down (native path only — the fetcher path
 * also fills it via `readBounded`'s own capture); a caller that only cares
 * about the replayed text/usage never needs to touch it. One class, one
 * shape, for all three streaming clients (`client.ts`) and both
 * `NativeChatHttpPort` code paths. */
export class StreamAbortedError extends Error {
  override readonly name = "StreamAbortedError";
  readonly partialBody?: Uint8Array;
  readonly partial: PartialStream;

  constructor(
    partial: PartialStream,
    options: { readonly partialBody?: Uint8Array; readonly cause?: unknown } = {},
  ) {
    super(
      "stream aborted in flight",
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.partial = partial;
    if (options.partialBody !== undefined) this.partialBody = options.partialBody;
    streamAborts.add(this);
  }
}

/** No bytes/text/usage captured yet — the abort happened before any partial
 * data existed to replay (e.g. before headers, or before a native abort's
 * response even started streaming a body). A single frozen instance: never
 * mutated, safe to share across every call site that needs a placeholder. */
export const emptyPartialStream: PartialStream = Object.freeze({
  text: "",
  reasoningChars: 0,
  toolArgumentChars: 0,
  usage: null,
});

/** Reduces whatever a streaming client already reconstructed from the
 * partial SSE frames (`normalized.reasoning`/`.toolCalls`, always
 * exception-safe on incomplete input) into the smaller `PartialStream`
 * shape a `StreamAbortedError` carries. `text`/`usage` are the caller's to
 * decide — `text` because a client's own reconstruction (e.g. Responses'
 * `output`) can require a "done" frame that never arrives before an abort,
 * even though the delta already reached `onText`; `usage` because only
 * Anthropic's `message_start` counts, per `PartialStream`'s contract. */
export function partialFromNormalized(
  normalized: NormalizedResponse,
  overrides: { readonly text: string; readonly usage?: PartialStream["usage"] },
): PartialStream {
  return {
    text: overrides.text,
    reasoningChars: normalized.reasoning?.length ?? 0,
    toolArgumentChars: normalized.toolCalls.reduce((sum, call) => sum + call.arguments.length, 0),
    usage: overrides.usage ?? null,
  };
}

/** Wraps `callbacks.onText` so a caller can recover exactly the text a
 * partial replay already sent through it (`PartialStream.text`'s contract)
 * without re-deriving it from whatever structure the client reconstructs —
 * the original `onText` still fires, unchanged, for the real caller. */
export function withTextTracking(callbacks: StreamCallbacks): {
  readonly callbacks: StreamCallbacks;
  readonly text: () => string;
} {
  const received: string[] = [];
  return {
    callbacks: {
      ...callbacks,
      onText: (text) => {
        received.push(text);
        callbacks.onText?.(text);
      },
    },
    text: () => received.join(""),
  };
}

/** A stream-truncation error carries whatever bytes arrived before the
 * connection reset, so a streaming caller can replay the already-received
 * deltas through its callbacks (contract-t11 assertion 49: "quebra de
 * transporte após delta parcial emite o delta e depois response.failed")
 * instead of discarding them along with the failed read. */
export interface StreamTruncationError extends Error {
  readonly partialBody?: Uint8Array;
}

export function hasPartialBody(
  error: unknown,
): error is (StreamTruncationError | StreamAbortedError) & { partialBody: Uint8Array } {
  return (
    error instanceof Error &&
    "partialBody" in error &&
    (error as StreamTruncationError).partialBody !== undefined
  );
}

/** ADR 0005: rethrows a failed streaming request, replaying any partial SSE
 * frames it carries through the caller's callbacks first (`buildPartial`).
 * A plain `StreamTruncationError` (non-abort reset) keeps its "incomplete
 * chunked read" identity (assertion 49); only a genuine `StreamAbortedError`
 * gets rethrown with `partial` filled in. */
export function rethrowAborted(
  error: unknown,
  buildPartial: (partialBody: Uint8Array) => PartialStream,
): never {
  if (!hasPartialBody(error)) throw error;
  let partial: PartialStream = emptyPartialStream;
  try {
    partial = buildPartial(error.partialBody);
  } catch {
    // Defensive fallback only: `parseSse` (client.ts), called here with
    // `tolerateTruncatedTail: true`, no longer throws for a truncated
    // trailing SSE frame in THIS (abort) path — it discards just that
    // frame and returns whatever parsed before it (issue #567; the normal,
    // never-aborted path keeps throwing on any malformed frame, rodada 2
    // do veredito da PR #572). Reaching here instead means something
    // downstream of `parseSse` threw partway through: the per-client
    // assembler (`assembleStreamedResponse`/`anthropicStream`/
    // `responsesStream`), `replayAnthropicText`, `anthropicPartialUsage`,
    // `this.options.transport.normalizeResponse`, or even the caller's own
    // `onText` (reached through `tracked.callbacks`). Whatever any of
    // those already sent through the callbacks before the throw stays
    // replayed — only the aggregated `partial` (text/usage) falls back to
    // empty here.
  }
  if (error instanceof StreamAbortedError) {
    throw new StreamAbortedError(partial, { partialBody: error.partialBody, cause: error.cause });
  }
  throw error;
}

function toNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** The success-path replay loop for Anthropic's `content_block_delta`
 * text deltas, reused verbatim for the partial-on-abort replay
 * (`client.ts`'s `AnthropicMessagesClient.stream`). */
export function replayAnthropicText(chunks: readonly unknown[], callbacks: StreamCallbacks): void {
  for (const raw of chunks) {
    const event = record(raw);
    const delta = record(event.delta);
    if (
      event.type === "content_block_delta" &&
      delta.type === "text_delta" &&
      typeof delta.text === "string"
    )
      callbacks.onText?.(delta.text);
  }
}

/** `PartialStream`'s contract: usage only when a usage-bearing frame arrived
 * before the abort — today only Anthropic's `message_start`. A
 * `message_start` that itself carries no `usage` object (issue #567 — e.g.
 * one truncated by the same abort that stops the whole stream) returns
 * `null` too, never a zeroed `Usage`: a zeroed object would be
 * indistinguishable from "no message_start arrived at all" for a caller
 * that only checks `partial.usage === null`. */
export function anthropicPartialUsage(chunks: readonly unknown[]): Usage | null {
  for (const raw of chunks) {
    const event = record(raw);
    if (event.type !== "message_start") continue;
    const message = record(event.message);
    if (typeof message.usage !== "object" || message.usage === null) return null;
    const usage = record(message.usage);
    return {
      inputTokens: toNumber(usage.input_tokens),
      outputTokens: toNumber(usage.output_tokens),
      cacheReadTokens: toNumber(usage.cache_read_input_tokens),
      cacheWriteTokens: toNumber(usage.cache_creation_input_tokens),
      reasoningTokens: 0,
    };
  }
  return null;
}

export interface ProviderCallFailedOptions {
  readonly cause?: unknown;
  readonly statusCode?: number;
  readonly code?: string;
  readonly retryAfter?: number;
  readonly response?: unknown;
  readonly payload?: unknown;
}

const TOOL_CHOICE_HINT =
  "This route rejected tool_choice for this request. Check the options or choose a compatible route.";

// Only provider diagnostic fields count. A copied prompt elsewhere in the
// envelope, a malformed tool name or an unrelated refusal is not evidence.
function rejectsToolChoice(message: unknown): boolean {
  if (typeof message !== "string") return false;
  const text = message.slice(0, 1024).replace(/['"`]/gu, "").trimStart();
  return (
    /^tool_choice (?:is )?(?:not supported|unsupported|not allowed)\b/iu.test(text) ||
    /^(?:this |the )?(?:model|provider|route) does not support (?:forced )?tool_choice\b/iu.test(
      text,
    ) ||
    /^unsupported (?:parameter|option):? tool_choice\b/iu.test(text) ||
    /^thinking may not be enabled when tool_choice forces tool use\b/iu.test(text)
  );
}

function toolChoiceRefusal(message: string, payload: unknown): boolean {
  const error = record(record(payload).error);
  if (rejectsToolChoice(message) || rejectsToolChoice(error.message)) return true;
  // OpenRouter can wrap the upstream diagnostic as a JSON string. Parse
  // only one bounded layer, never recursively search arbitrary values.
  const raw = record(error.metadata).raw;
  if (typeof raw !== "string" || raw.length > 16_384) return false;
  if (rejectsToolChoice(raw)) return true;
  if (!raw.trimStart().startsWith("{")) return false;
  try {
    const upstream = record(JSON.parse(raw));
    return rejectsToolChoice(record(upstream.error).message) || rejectsToolChoice(upstream.message);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return false; // Preserve the original provider fault when the wrapper is malformed.
  }
}

export class ProviderCallFailed extends Error {
  override readonly name = "ProviderCallFailed";
  readonly statusCode: number | undefined;
  readonly code: string | undefined;
  readonly retryAfter: number | undefined;
  readonly response: unknown;
  readonly payload: unknown;
  readonly toolChoiceUnsupported: boolean;

  constructor(message: string, options: ProviderCallFailedOptions = {}) {
    const refusal = options.statusCode === 400 && toolChoiceRefusal(message, options.payload);
    super(
      refusal ? TOOL_CHOICE_HINT : message,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.toolChoiceUnsupported = refusal;
    this.statusCode = options.statusCode;
    this.code = options.code;
    this.retryAfter = options.retryAfter;
    this.response = options.response;
    // Both public formatters quote the payload. Never send an upstream
    // prompt, authorization header or raw provider body with this hint.
    this.payload = refusal ? { error: { message: TOOL_CHOICE_HINT } } : options.payload;
  }
}

const chatFaults = {
  INCOMPLETE: "missing finish_reason",
  INVALID_STREAM: "invalid SSE stream",
  INVALID_RESPONSE: "invalid JSON response or missing choices",
  INVALID_TOOL_CALL: "incomplete tool-call stream or invalid arguments",
  ERROR: "provider reported an error",
} as const;

// HTTP 200: não atribua outro status à resposta. Os formatadores públicos
// citariam o payload e a mensagem remota pode conter credenciais.
function providerDiagnosticKind(value: unknown): ErrorKind {
  const code = value instanceof JsonFloat ? value.value : value;
  if (typeof code !== "number" && typeof code !== "string") return "unknown";
  const key = String(code).toLowerCase();
  if (
    quotaCodes.has(key) ||
    ["429", "402", "rate_limit_error", "insufficient_credits"].includes(key)
  )
    return "quota_exhausted";
  if (
    [
      "401",
      "403",
      "invalid_api_key",
      "authentication_error",
      "permission_error",
      "unauthorized",
    ].includes(key)
  )
    return "auth_failed";
  if (
    /^5[0-9]{2}$/u.test(key) ||
    ["overloaded", "overloaded_error", "server_error", "service_unavailable"].includes(key)
  )
    return "route_fault";
  return "unknown";
}

export class ChatCompletionsFailure extends ProviderCallFailed {
  readonly kind: ErrorKind;

  constructor(
    reason: keyof typeof chatFaults,
    readonly usage: Usage | null,
    diagnostic?: unknown,
  ) {
    const error = record(diagnostic);
    const primary = providerDiagnosticKind(error.code);
    const kind = primary === "unknown" ? providerDiagnosticKind(error.type) : primary;
    const code = "CHAT_COMPLETIONS_" + reason;
    const detail = kind === "unknown" ? "" : " (" + kind + ")";
    super(code + ": " + chatFaults[reason] + detail, { code });
    this.kind = kind;
  }
}

const anthropicFaults = {
  INCOMPLETE: "missing message_stop or stop_reason",
  INVALID_STREAM: "invalid SSE stream",
  INVALID_RESPONSE: "invalid Messages response",
  INVALID_TOOL_CALL: "invalid tool input",
  ERROR: "provider reported an error",
  INTERRUPTED: "provider response interrupted",
} as const;

export class AnthropicMessagesFailure extends ProviderCallFailed {
  readonly kind: ErrorKind;

  constructor(
    reason: keyof typeof anthropicFaults,
    readonly usage: Usage | null,
    diagnostic?: unknown,
    cause?: unknown,
  ) {
    const upstreamKind = providerDiagnosticKind(record(diagnostic).type);
    const kind = cause === undefined ? upstreamKind : "route_fault";
    const code = "ANTHROPIC_" + reason;
    const detail = kind === "unknown" ? "" : " (" + kind + ")";
    super(code + ": " + anthropicFaults[reason] + detail, { code, cause });
    this.kind = kind;
  }
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** `code`/`payload.error.code`/`payload.error.type`/mensagem citam "model"
 * — o indício de modelo que separa um 404 de rota genérico
 * (`model_not_found` da issue #397) de qualquer outro 404. Estrutural,
 * igual ao resto do classificador — não depende do shape exato de nenhum
 * provedor específico. */
function looksLikeModelNotFound(value: Readonly<Record<string, unknown>>): boolean {
  if (typeof value.code === "string" && /model/iu.test(value.code)) return true;
  const payloadError = object(object(value.payload).error);
  if (typeof payloadError.code === "string" && /model/iu.test(payloadError.code)) return true;
  if (typeof payloadError.type === "string" && /model/iu.test(payloadError.type)) return true;
  return typeof value.message === "string" && /model/iu.test(value.message);
}

export function classifyProviderError(error: unknown): ErrorKind | null {
  if (error instanceof ChatCompletionsFailure || error instanceof AnthropicMessagesFailure)
    return error.kind;
  if (error instanceof RateLimitError) return "quota_exhausted";
  const value = object(error);
  if (value.statusCode === 429 || value.status === 429) return "quota_exhausted";
  if (typeof value.code === "string" && quotaCodes.has(value.code)) return "quota_exhausted";
  if (value.statusCode === 401 || value.statusCode === 403) return "auth_failed";
  if (value.statusCode === 404 && looksLikeModelNotFound(value)) return "model_not_found";
  if (error instanceof ProviderCallFailed && error.toolChoiceUnsupported)
    return "tool_choice_unsupported";
  if (typeof value.code === "string" && networkFaultCodes.has(value.code)) return "route_fault";
  if (typeof value.statusCode === "number" && value.statusCode >= 500 && value.statusCode < 600)
    return "route_fault";
  // Qualquer outro ProviderCallFailed é um erro de provedor sem
  // mapeamento fino — nomeado como "unknown", nunca engolido como `null`
  // (invariante 2, issue #397). Um erro que não é de provedor (não
  // embrulhado em ProviderCallFailed) continua null: o resto da cadeia
  // (child-runner.ts) já trata `null` como "não é uma falha de provedor".
  if (error instanceof ProviderCallFailed) return "unknown";
  return null;
}

function positiveSeconds(value: unknown): number | null {
  if (typeof value === "boolean" || (typeof value !== "number" && typeof value !== "string"))
    return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function headerValue(headers: unknown, name: string): unknown {
  if (headers instanceof Headers) return headers.get(name);
  const source = object(headers);
  return source[name];
}

export function retryAfterSeconds(error: unknown): number | null {
  const value = object(error);
  const direct = positiveSeconds(value.retryAfter);
  if (direct !== null) return direct;
  return positiveSeconds(headerValue(object(value.response).headers, "retry-after"));
}

/** Whether an exceeded Retry-After disarms the retry outright (rather than
 * just being un-honorable and falling back to backoff), and the seconds
 * threshold above which that applies. The two provider SDKs the oracle
 * delegates to genuinely diverge here — [fio] measured directly against
 * both real installed SDKs (openai 3.6.0, anthropic 1.2.0) via a local HTTP
 * stub returning 429 with a far-future Retry-After date: the openai SDK
 * makes exactly 1 request (disarms), the anthropic SDK still makes 3
 * (retries via backoff, only the *honoring* of the literal value is capped
 * at 60s). Neither Lohra client wrapper (OpenAIClient, AnthropicClient,
 * ResponsesClient in agent/client.py) overrides retry behavior, so this is
 * the SDK default in both cases, not Lohra-authored policy. */
export interface RetryPolicy {
  readonly maxRetryAfterSeconds: number;
  readonly disarmWhenRetryAfterExceedsMax: boolean;
}

// openai Python SDK default (_base_client.py: MAX_RETRY_AFTER_DELAY = 120,
// _should_retry disarms when a parsed Retry-After exceeds it). Used by the
// oracle's OpenAIClient and ResponsesClient — both wrap openai.OpenAI.
export const openAiRetryPolicy: RetryPolicy = {
  maxRetryAfterSeconds: 120,
  disarmWhenRetryAfterExceedsMax: true,
};

// anthropic Python SDK default (_base_client.py: _calculate_retry_timeout
// caps honoring at 60s, but _should_retry never consults Retry-After at
// all — eligibility is status-code-only). Used by the oracle's
// AnthropicClient, which wraps anthropic.Anthropic.
export const anthropicRetryPolicy: RetryPolicy = {
  maxRetryAfterSeconds: 60,
  disarmWhenRetryAfterExceedsMax: false,
};

const initialRetryDelayMs = 500;
const maxRetryDelayMs = 8_000;

/** Mirrors both SDKs' `_parse_retry_after_header`: retry-after-ms (float
 * ms) first, then retry-after as float seconds, then retry-after as an
 * HTTP-date. Returns null when none parse — [fio] measured: a genuinely
 * unparseable value (e.g. "banana") does NOT disarm retry on either SDK,
 * it simply falls through to status-code eligibility + backoff timing,
 * same as no header at all. Real HTTP responses always carry a native
 * Headers instance here (Fetch API, case-insensitive .get() by spec), so
 * this never needs the case-sensitivity handling errors.ts's headerValue()
 * applies for constructed/mocked error objects. */
function parseRetryAfterHeader(headers: Headers): number | null {
  const ms = headers.get("retry-after-ms");
  if (ms !== null) {
    const parsed = Number(ms);
    if (Number.isFinite(parsed)) return parsed / 1000;
  }
  const seconds = headers.get("retry-after");
  if (seconds === null) return null;
  const asNumber = Number(seconds);
  if (Number.isFinite(asNumber)) return asNumber;
  const asDate = Date.parse(seconds);
  return Number.isFinite(asDate) ? (asDate - Date.now()) / 1000 : null;
}

/** Mirrors both SDKs' `_should_retry`: an explicit `x-should-retry`
 * override wins outright; otherwise (for policies that disarm) a
 * Retry-After that parses but exceeds the policy's cap refuses retry
 * entirely; otherwise eligibility is status-code-only (408, 409, 429, or
 * any 5xx) — connection/exception-level failures are deliberately out of
 * scope here and remain non-retried, matching T11's pinned midbreak
 * fixture. */
export function shouldRetryStatus(status: number, headers: Headers, policy: RetryPolicy): boolean {
  const override = headers.get("x-should-retry");
  if (override === "true") return true;
  if (override === "false") return false;
  if (policy.disarmWhenRetryAfterExceedsMax) {
    const retryAfter = parseRetryAfterHeader(headers);
    if (retryAfter !== null && retryAfter > policy.maxRetryAfterSeconds) return false;
  }
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

/** Mirrors both SDKs' `_calculate_retry_timeout`: a Retry-After that
 * parses to a positive value within the policy's cap is honored literally
 * (in ms); otherwise falls back to jittered exponential backoff
 * (500ms * 2^attempt, capped at 8s, jitter in (0.75, 1]). `attempt` is the
 * count of retries already completed (0 for the first retry), matching
 * the SDKs' `nb_retries`. */
export function calculateRetryDelayMs(
  attempt: number,
  headers: Headers,
  policy: RetryPolicy,
): number {
  const retryAfter = parseRetryAfterHeader(headers);
  if (retryAfter !== null && retryAfter > 0 && retryAfter <= policy.maxRetryAfterSeconds)
    return retryAfter * 1000;
  const backoff = Math.min(initialRetryDelayMs * 2 ** attempt, maxRetryDelayMs);
  const jitter = 1 - 0.25 * Math.random();
  const timeout = backoff * jitter;
  return timeout >= 0 ? timeout : 0;
}
