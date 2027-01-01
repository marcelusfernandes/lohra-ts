import { capacityHttpPort } from "./capacity.js";
import type { CapacityContext, TrackCleanup } from "../orchestration/capacity-action.js";
import { assembleStreamedResponse, chatPartial } from "./stream.js";
import { chatChunks, parseChatJson } from "./stream-integrity.js";
import {
  ChatCompletionsFailure,
  hasPartialBody,
  ProviderCallFailed,
  ResponseTooLargeError,
  StreamAbortedError,
  anthropicPartialUsage,
  anthropicRetryPolicy,
  calculateRetryDelayMs,
  emptyPartialStream,
  openAiRetryPolicy,
  partialFromNormalized,
  replayAnthropicText,
  rethrowAborted,
  shouldRetryStatus,
  withTextTracking,
  type RetryPolicy,
  type StreamTruncationError,
} from "./errors.js";
import {
  parseJsonPreservingNumbers,
  stringifyJsonPreservingNumbers,
} from "../serialization/json-numbers.js";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { chatCompletionsBody, type ChatCompletionsTransport } from "./chat-completions.js";
import type { AnthropicMessagesTransport } from "./anthropic-messages.js";
import { responsesPartial, responsesStream } from "./responses-stream.js";
import type { ResponsesTransport } from "./responses.js";
import type {
  ChatHttpPort,
  ChatHttpRequest,
  ChatKwargs,
  HttpResponseData,
  NormalizedResponse,
  StreamCallbacks,
  Usage,
} from "./types.js";

const defaultTimeoutMs = 30_000;
const defaultMaxBytes = 4_000_000;

// Uma queda no meio do corpo chunked chega como "aborted"/ECONNRESET.
// Nomeie o corte. No fechamento normal quem valida o término é o montador SSE.
function describeResponseStreamError(
  error: unknown,
  headers: NodeJS.Dict<string | string[]>,
  partialBody: Uint8Array,
  chat: boolean,
): Error {
  if (!(error instanceof Error)) return new Error(String(error));
  const transferEncoding = headers["transfer-encoding"];
  const chunked =
    typeof transferEncoding === "string"
      ? transferEncoding.includes("chunked")
      : Array.isArray(transferEncoding) &&
        transferEncoding.some((value) => value.includes("chunked"));
  const resetLike =
    (error as NodeJS.ErrnoException).code === "ECONNRESET" || error.message === "aborted";
  if (!resetLike || (!chunked && !chat)) return error;
  const truncationError: StreamTruncationError = chunked
    ? new Error(
        "peer closed connection without sending complete message body (incomplete chunked read)",
        {
          cause: error,
        },
      )
    : error;
  // No reset nativo de Chat com Content-Length preserve inclusive o ECONNRESET
  // original. Os bytes ficam disponíveis para recuperação, fora do JSON do erro.
  if (partialBody.byteLength > 0)
    Object.defineProperty(truncationError, "partialBody", { value: partialBody });
  return truncationError;
}

function concatChunks(chunks: readonly Uint8Array[], size: number): Uint8Array {
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/** ADR 0005. O primeiro sinal vence. A identidade da causa distingue o
 * timer do chamador mesmo quando ambos usam a mensagem REQUEST_TIMEOUT.
 * Nunca devolva o objeto de erro entregue ao produtor em um timeout. */
function interruption(
  signal: AbortSignal,
  timeout: Error,
  chunks: readonly Uint8Array[] = [],
  size = 0,
): Error {
  if (signal.reason === timeout) return new Error("REQUEST_TIMEOUT");
  return new StreamAbortedError(emptyPartialStream, {
    partialBody: concatChunks(chunks, size),
    cause: signal.reason,
  });
}

async function readBounded(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  timeout: Error,
  trackCleanup?: TrackCleanup,
): Promise<Uint8Array> {
  if (response.body === null) {
    if (signal.aborted) throw interruption(signal, timeout);
    return new Uint8Array();
  }
  const reader = (response.body as unknown as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  // O cancelamento encerra o read pendente. A limpeza da fonte pode
  // nunca terminar ou falhar com dados do corpo. Preserve a falha primária.
  const cancel = (reason: unknown): void => {
    const cleanup = reader.cancel(reason);
    trackCleanup?.(cleanup);
    void cleanup.catch((error: unknown) => {
      if (error !== reason) process.emitWarning("fetch response cleanup failed");
    });
  };
  const cancelForAbort = (): void => {
    cancel(signal.reason);
  };
  if (signal.aborted) cancelForAbort();
  else signal.addEventListener("abort", cancelForAbort, { once: true });
  try {
    for (;;) {
      // O leitor pode retornar done ou rejeitar após o cancelamento.
      let result;
      try {
        result = await reader.read();
      } catch (error) {
        if (signal.aborted) throw interruption(signal, timeout, chunks, size);
        throw error;
      }
      // O pull pode entregar um bloco e cancelar no mesmo ciclo, antes
      // desta continuação. Conte só os blocos inteiros que cabem no limite.
      if (!result.done) {
        const received = size + result.value.byteLength;
        if (received <= maxBytes) {
          chunks.push(result.value);
          size = received;
        } else if (!signal.aborted) {
          cancel(new ResponseTooLargeError(maxBytes, received));
          throw new ResponseTooLargeError(maxBytes, received);
        }
      }
      if (signal.aborted) throw interruption(signal, timeout, chunks, size);
      if (result.done) return concatChunks(chunks, size);
    }
  } finally {
    signal.removeEventListener("abort", cancelForAbort);
    reader.releaseLock();
  }
}

export class NativeChatHttpPort implements ChatHttpPort {
  constructor(private readonly fetcher?: typeof fetch) {}

  async post(request: ChatHttpRequest, trackCleanup?: TrackCleanup): Promise<HttpResponseData> {
    if (this.fetcher === undefined) return this.postNative(request, trackCleanup);
    const controller = new AbortController();
    const abort = (): void => {
      controller.abort(request.signal?.reason);
    };
    request.signal?.addEventListener("abort", abort, { once: true });
    if (request.signal?.aborted === true) abort();
    const timeoutReason = new Error("REQUEST_TIMEOUT");
    const timeout = setTimeout(() => {
      controller.abort(timeoutReason);
    }, request.timeoutMs);
    try {
      let response: Response;
      try {
        response = await this.fetcher(request.url, {
          method: "POST",
          headers: { ...request.headers },
          body: request.body,
          signal: controller.signal,
          redirect: "error",
        });
      } catch (error) {
        if (controller.signal.aborted) throw interruption(controller.signal, timeoutReason);
        throw error;
      }
      return {
        status: response.status,
        headers: response.headers,
        body: await readBounded(
          response,
          request.maxBytes,
          controller.signal,
          timeoutReason,
          trackCleanup,
        ),
      };
    } finally {
      clearTimeout(timeout);
      request.signal?.removeEventListener("abort", abort);
    }
  }

  /** ADR 0005: `abortedByCaller` (set only by the `request.signal` listener,
   * never the timeout) is the single point of truth `fail()` checks for
   * both error exits — `response.on("error")`/`child.on("error")` used to
   * race two independent rejections; now both funnel through it. */
  private async postNative(
    request: ChatHttpRequest,
    trackCleanup?: TrackCleanup,
  ): Promise<HttpResponseData> {
    const url = new URL(request.url);
    if (url.protocol !== "http:" && url.protocol !== "https:")
      throw new Error(`UNSUPPORTED_PROTOCOL:${url.protocol}`);
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    return await new Promise<HttpResponseData>((resolve, reject) => {
      let abortedByCaller = false;
      const chunks: Buffer[] = [];
      const fail = (error: unknown, headers?: NodeJS.Dict<string | string[]>): void => {
        if (abortedByCaller) {
          reject(
            new StreamAbortedError(emptyPartialStream, {
              partialBody: new Uint8Array(Buffer.concat(chunks)),
              cause: request.signal?.reason,
            }),
          );
          return;
        }
        reject(
          headers === undefined || error instanceof ResponseTooLargeError
            ? error instanceof Error
              ? error
              : new Error(String(error))
            : describeResponseStreamError(
                error,
                headers,
                Buffer.concat(chunks),
                url.pathname.endsWith("/chat/completions"),
              ),
        );
      };
      const child = send(
        url,
        {
          method: "POST",
          headers: { ...request.headers, "content-length": Buffer.byteLength(request.body) },
        },
        (response) => {
          if ((response.statusCode ?? 0) >= 300 && (response.statusCode ?? 0) < 400) {
            response.resume();
            reject(new Error("REDIRECT_NOT_ALLOWED"));
            return;
          }
          let size = 0;
          response.on("data", (chunk: Buffer) => {
            size += chunk.byteLength;
            if (size > request.maxBytes) {
              response.destroy(new ResponseTooLargeError(request.maxBytes, size));
              return;
            }
            chunks.push(chunk);
          });
          response.on("error", (error: unknown) => {
            fail(error, response.headers);
          });
          response.on("end", () => {
            const headers = new Headers();
            for (const [key, value] of Object.entries(response.headers)) {
              if (value === undefined) continue;
              headers.set(key, Array.isArray(value) ? value.join(", ") : value);
            }
            resolve({
              status: response.statusCode ?? 0,
              headers,
              body: new Uint8Array(Buffer.concat(chunks)),
            });
          });
        },
      );
      // Um redirecionamento recusa o resultado antes de drenar o corpo.
      // Abort, erro e timeout também podem anteceder o fechamento do pedido.
      trackCleanup?.(new Promise<void>((done) => child.once("close", done)));
      child.setTimeout(request.timeoutMs, () => {
        child.destroy(new Error("REQUEST_TIMEOUT"));
      });
      const abort = (): void => {
        abortedByCaller = true;
        const reason: unknown = request.signal?.reason;
        child.destroy(reason instanceof Error ? reason : new Error("ABORTED"));
      };
      request.signal?.addEventListener("abort", abort, { once: true });
      if (request.signal?.aborted === true) abort();
      child.once("close", () => {
        request.signal?.removeEventListener("abort", abort);
      });
      child.on("error", (error: unknown) => {
        fail(error);
      });
      child.end(request.body);
    });
  }
}

/** Abort-aware delay for the retry loop. A retry-after value can honor up
 * to 120s (openai policy); without this listening for `signal`, a caller
 * that aborts mid-wait (e.g. a client disconnect) would hang until the
 * full backoff/retry-after elapsed instead of unwinding immediately. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("ABORTED"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("ABORTED"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseJson(body: Uint8Array): unknown {
  return JSON.parse(new TextDecoder().decode(body)) as unknown;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function providerFailure(response: HttpResponseData): ProviderCallFailed {
  let payload: unknown = null;
  try {
    payload = parseJson(response.body);
  } catch {
    // The status remains the structured cause when an error body is not JSON.
  }
  const error = record(record(payload).error);
  const message =
    typeof error.message === "string" ? error.message : `HTTP ${String(response.status)}`;
  const code = typeof error.code === "string" ? error.code : undefined;
  return new ProviderCallFailed(message, {
    statusCode: response.status,
    ...(code === undefined ? {} : { code }),
    response: { headers: response.headers },
    payload,
  });
}

function* sseFrames(body: Uint8Array) {
  // SSE aceita LF, CRLF e CR inclusive em blocos adjacentes.
  const blocks = new TextDecoder().decode(body).replace(/\r\n?/gu, "\n").split("\n\n");
  for (const block of blocks) {
    const lines = block.split("\n");
    const data = lines
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    yield { data, lines };
  }
}

// ADR 0005, #567. Apenas a recuperação dos bytes parciais de um corte
// tolera o último evento quebrado. Um corpo normal falha em vez de ocultar
// JSON inválido. Conserve os eventos legíveis anteriores para deltas e uso.
function parseSse(
  body: Uint8Array,
  parse: (value: string) => unknown = (value) => JSON.parse(value) as unknown,
  options: { readonly tolerateTruncatedTail?: boolean } = {},
): unknown[] {
  const chunks: unknown[] = [];
  for (const { data } of sseFrames(body)) {
    if (!data) continue;
    if (data === "[DONE]") break;
    if (options.tolerateTruncatedTail !== true) {
      chunks.push(parse(data));
      continue;
    }
    try {
      chunks.push(parse(data));
    } catch {
      // Abort path only (tolerateTruncatedTail): nothing after this block
      // could be valid either, so stop here instead of skipping ahead.
      break;
    }
  }
  return chunks;
}

// Preserve a identidade do erro de transporte, inclusive quando congelado.
// O replay com callbacks pertence ao cliente. Só na falha, recuperamos os
// contadores dos bytes já limitados, sem reemitir deltas nem estimar tokens.
export function chatFailureUsage(error: unknown): Usage | null | undefined {
  if (error instanceof ChatCompletionsFailure) return error.usage;
  if (error instanceof StreamAbortedError || !hasPartialBody(error)) return undefined;
  if (!(error.partialBody instanceof Uint8Array)) return undefined;
  const chunks = parseSse(error.partialBody, parseJsonPreservingNumbers, {
    tolerateTruncatedTail: true,
  });
  const usage = chatPartial(chunks, {}).usage;
  if (usage !== null || chunks.length === 0) return usage;
  // Em Chat, até um evento só com usage vazio indica uma chamada não
  // medida. Ignore os eventos tipados das rotas Responses e Messages.
  const chat = chunks.some(
    (chunk) =>
      typeof chunk === "object" &&
      chunk !== null &&
      ("choices" in chunk || ("usage" in chunk && !("type" in chunk))),
  );
  return chat ? null : undefined;
}

export interface ChatCompletionsClientOptions {
  readonly provider?: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly transport: ChatCompletionsTransport;
  readonly http?: ChatHttpPort;
  readonly capacity?: CapacityContext;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly maxRetries?: number;
}

export class ChatCompletionsClient {
  private readonly http: ChatHttpPort;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxRetries: number;
  private closed = false;

  constructor(private readonly options: ChatCompletionsClientOptions) {
    this.http = capacityHttpPort(
      options.http ?? new NativeChatHttpPort(),
      options.capacity,
      () => !this.closed,
    );
    this.timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    this.maxResponseBytes = options.maxResponseBytes ?? defaultMaxBytes;
    this.maxRetries = options.maxRetries ?? 2;
  }

  async create(
    kwargs: ChatKwargs,
    signal?: AbortSignal,
    capacity?: CapacityContext,
  ): Promise<NormalizedResponse> {
    const response = await this.request(kwargs, signal, capacity);
    return this.options.transport.normalizeResponse(
      parseChatJson(new TextDecoder().decode(response.body)),
    );
  }

  async stream(
    kwargs: ChatKwargs,
    callbacks: StreamCallbacks = {},
    signal?: AbortSignal,
    capacity?: CapacityContext,
  ): Promise<NormalizedResponse> {
    const first = { ...kwargs, stream: true, stream_options: { include_usage: true } };
    let response: HttpResponseData;
    try {
      try {
        response = await this.request(first, signal, capacity);
      } catch (error) {
        if (!String(error).includes("stream_options")) throw error;
        response = await this.request({ ...kwargs, stream: true }, signal, capacity);
      }
    } catch (error) {
      rethrowAborted(error, (partialBody) =>
        chatPartial(
          parseSse(partialBody, parseJsonPreservingNumbers, { tolerateTruncatedTail: true }),
          callbacks,
        ),
      );
    }
    return this.options.transport.normalizeResponse(
      assembleStreamedResponse(chatChunks(sseFrames(response.body), response.body), callbacks),
    );
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.http.close?.();
  }

  private async request(
    body: ChatKwargs,
    signal?: AbortSignal,
    capacity?: CapacityContext,
  ): Promise<HttpResponseData> {
    if (this.closed) throw new Error("CLIENT_CLOSED");
    const request: ChatHttpRequest = {
      url: `${this.options.baseUrl.replace(/\/$/u, "")}/chat/completions`,
      headers: {
        authorization: `Bearer ${this.options.apiKey}`,
        accept: "application/json",
        "content-type": "application/json",
        "x-stainless-retry-count": "0",
      },
      body: JSON.stringify(chatCompletionsBody(this.options.provider, body)),
      timeoutMs: this.timeoutMs,
      maxBytes: this.maxResponseBytes,
      ...(signal === undefined ? {} : { signal }),
    };
    const http = capacityHttpPort(this.http, capacity, () => !this.closed);
    let attempt = 0;
    for (;;) {
      let response: HttpResponseData;
      try {
        response = await http.post({
          ...request,
          headers: { ...request.headers, "x-stainless-retry-count": String(attempt) },
        });
      } catch (error) {
        throw error instanceof Error
          ? error
          : new ProviderCallFailed("provider request failed", { cause: error });
      }
      if (response.status >= 200 && response.status < 300) return response;
      if (
        attempt < this.maxRetries &&
        shouldRetryStatus(response.status, response.headers, openAiRetryPolicy)
      ) {
        await sleep(calculateRetryDelayMs(attempt, response.headers, openAiRetryPolicy), signal);
        attempt += 1;
        continue;
      }
      throw providerFailure(response);
    }
  }
}

interface ProviderClientOptions<TTransport> {
  readonly baseUrl: string;
  readonly transport: TTransport;
  readonly http?: ChatHttpPort;
  readonly capacity?: CapacityContext;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly maxRetries?: number;
}

export interface AnthropicMessagesClientOptions extends ProviderClientOptions<AnthropicMessagesTransport> {
  readonly apiKey: string;
}

async function providerPost(
  http: ChatHttpPort,
  request: ChatHttpRequest,
  maxRetries: number,
  policy: RetryPolicy,
): Promise<HttpResponseData> {
  let attempt = 0;
  for (;;) {
    const response = await http.post(request);
    if (response.status >= 200 && response.status < 300) return response;
    if (attempt < maxRetries && shouldRetryStatus(response.status, response.headers, policy)) {
      await sleep(calculateRetryDelayMs(attempt, response.headers, policy), request.signal);
      attempt += 1;
      continue;
    }
    throw providerFailure(response);
  }
}

function anthropicStream(chunks: readonly unknown[]): unknown {
  const content: Record<string, unknown>[] = [];
  const usage: Record<string, unknown> = {};
  let stopReason: unknown = null;
  for (const raw of chunks) {
    const event = record(raw);
    if (event.type === "message_start") Object.assign(usage, record(record(event.message).usage));
    if (event.type === "content_block_start") {
      const index = typeof event.index === "number" ? event.index : content.length;
      content[index] = { ...record(event.content_block) };
    }
    if (event.type === "content_block_delta") {
      const index = typeof event.index === "number" ? event.index : 0;
      const block = content[index] ?? {};
      const delta = record(event.delta);
      const string = (value: unknown): string => (typeof value === "string" ? value : "");
      if (delta.type === "text_delta") block.text = string(block.text) + string(delta.text);
      if (delta.type === "thinking_delta")
        block.thinking = string(block.thinking) + string(delta.thinking);
      if (delta.type === "signature_delta")
        block.signature = string(block.signature) + string(delta.signature);
      if (delta.type === "input_json_delta")
        block.__json = string(block.__json) + string(delta.partial_json);
      content[index] = block;
    }
    if (event.type === "message_delta") {
      const delta = record(event.delta);
      stopReason = delta.stop_reason ?? stopReason;
      Object.assign(usage, record(event.usage));
    }
  }
  for (const block of content) {
    if (typeof block.__json === "string") {
      try {
        block.input = parseJsonPreservingNumbers(block.__json);
      } catch {
        block.input = {};
      }
      delete block.__json;
    }
  }
  return { content, stop_reason: stopReason, usage };
}

export class AnthropicMessagesClient {
  private readonly http: ChatHttpPort;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxRetries: number;
  private closed = false;

  constructor(private readonly options: AnthropicMessagesClientOptions) {
    this.http = capacityHttpPort(
      options.http ?? new NativeChatHttpPort(),
      options.capacity,
      () => !this.closed,
    );
    this.timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    this.maxResponseBytes = options.maxResponseBytes ?? defaultMaxBytes;
    this.maxRetries = options.maxRetries ?? 2;
  }

  async create(
    kwargs: ChatKwargs,
    signal?: AbortSignal,
    capacity?: CapacityContext,
  ): Promise<NormalizedResponse> {
    const response = await this.request(kwargs, signal, capacity);
    return this.options.transport.normalizeResponse(
      parseJsonPreservingNumbers(new TextDecoder().decode(response.body)),
    );
  }

  async stream(
    kwargs: ChatKwargs,
    callbacks: StreamCallbacks = {},
    signal?: AbortSignal,
    capacity?: CapacityContext,
  ): Promise<NormalizedResponse> {
    let response: HttpResponseData;
    try {
      response = await this.request({ ...kwargs, stream: true }, signal, capacity);
    } catch (error) {
      rethrowAborted(error, (partialBody) => {
        const chunks = parseSse(partialBody, parseJsonPreservingNumbers, {
          tolerateTruncatedTail: true,
        });
        const tracked = withTextTracking(callbacks);
        replayAnthropicText(chunks, tracked.callbacks);
        return partialFromNormalized(
          this.options.transport.normalizeResponse(anthropicStream(chunks)),
          {
            text: tracked.text(),
            usage: anthropicPartialUsage(chunks),
          },
        );
      });
    }
    const chunks = parseSse(response.body, parseJsonPreservingNumbers);
    replayAnthropicText(chunks, callbacks);
    return this.options.transport.normalizeResponse(anthropicStream(chunks));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.http.close?.();
  }

  private async request(
    body: ChatKwargs,
    signal?: AbortSignal,
    capacity?: CapacityContext,
  ): Promise<HttpResponseData> {
    if (this.closed) throw new Error("CLIENT_CLOSED");
    if (!this.options.apiKey)
      throw new TypeError(
        '"Could not resolve authentication method. Expected one of api_key, auth_token, or credentials to be set. Or for one of the `X-Api-Key` or `Authorization` headers to be explicitly omitted"',
      );
    return providerPost(
      capacityHttpPort(this.http, capacity, () => !this.closed),
      {
        url: `${this.options.baseUrl.replace(/\/$/u, "")}/v1/messages`,
        headers: {
          "x-api-key": this.options.apiKey,
          "anthropic-version": "2023-06-01",
          accept: "application/json",
          "content-type": "application/json",
        },
        body: stringifyJsonPreservingNumbers(body),
        timeoutMs: this.timeoutMs,
        maxBytes: this.maxResponseBytes,
        ...(signal === undefined ? {} : { signal }),
      },
      this.maxRetries,
      anthropicRetryPolicy,
    );
  }
}

export interface ResponsesClientOptions extends ProviderClientOptions<ResponsesTransport> {
  readonly token: string;
  readonly accountId?: string | null;
  readonly headers?: Readonly<Record<string, string>>;
}

export class ResponsesClient {
  private readonly http: ChatHttpPort;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxRetries: number;
  private closed = false;

  constructor(private readonly options: ResponsesClientOptions) {
    this.http = capacityHttpPort(
      options.http ?? new NativeChatHttpPort(),
      options.capacity,
      () => !this.closed,
    );
    this.timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    this.maxResponseBytes = options.maxResponseBytes ?? defaultMaxBytes;
    this.maxRetries = options.maxRetries ?? 2;
  }

  create(
    kwargs: ChatKwargs,
    signal?: AbortSignal,
    capacity?: CapacityContext,
  ): Promise<NormalizedResponse> {
    return this.stream(kwargs, {}, signal, capacity);
  }

  async stream(
    kwargs: ChatKwargs,
    callbacks: StreamCallbacks = {},
    signal?: AbortSignal,
    capacity?: CapacityContext,
  ): Promise<NormalizedResponse> {
    if (this.closed) throw new Error("CLIENT_CLOSED");
    let response: HttpResponseData;
    try {
      response = await providerPost(
        capacityHttpPort(this.http, capacity, () => !this.closed),
        {
          url: `${this.options.baseUrl.replace(/\/$/u, "")}/responses`,
          headers: {
            authorization: `Bearer ${this.options.token}`,
            originator: "codex_cli_rs",
            ...(this.options.accountId ? { "ChatGPT-Account-ID": this.options.accountId } : {}),
            ...(this.options.headers ?? {}),
            accept: "text/event-stream",
            "content-type": "application/json",
          },
          body: JSON.stringify({ ...kwargs, stream: true }),
          timeoutMs: this.timeoutMs,
          maxBytes: this.maxResponseBytes,
          ...(signal === undefined ? {} : { signal }),
        },
        this.maxRetries,
        openAiRetryPolicy,
      );
    } catch (error) {
      rethrowAborted(error, (partialBody) =>
        responsesPartial(
          parseSse(partialBody, undefined, { tolerateTruncatedTail: true }),
          callbacks,
        ),
      );
    }
    return this.options.transport.normalizeResponse(
      responsesStream(sseFrames(response.body), callbacks),
    );
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.http.close?.();
  }
}
