import { AsyncLocalStorage } from "node:async_hooks";
import { JsonFloat, parseJsonPreservingNumbers } from "../serialization/json-numbers.js";
import {
  ChatCompletionsFailure,
  ProviderCallFailed,
  StreamAbortedError,
  hasPartialBody,
} from "./errors.js";
import type { Usage } from "./types.js";

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function counter(value: unknown): number | undefined {
  const raw = value instanceof JsonFloat ? value.value : value;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

interface ChatUsage {
  readonly prompt_tokens?: number;
  readonly completion_tokens?: number;
  readonly cached_tokens?: number;
  readonly completion_tokens_details?: { readonly reasoning_tokens: number };
}

// Cada contador é cumulativo dentro da chamada. Só um valor informado
// substitui a leitura anterior, mesmo quando o novo valor é zero.
export function mergeChatUsage(previous: ChatUsage | null, value: unknown): ChatUsage | null {
  if (value == null) return previous;
  const usage = record(value);
  const prompt = counter(usage.prompt_tokens);
  const completion = counter(usage.completion_tokens);
  const detail = counter(record(usage.prompt_tokens_details).cached_tokens);
  // Compatibilidade com o fallback da Kimi quando o detalhe vem zerado.
  const cached = detail || (counter(usage.cached_tokens) ?? detail);
  const reasoning = counter(record(usage.completion_tokens_details).reasoning_tokens);
  if (prompt == null && completion == null && cached == null && reasoning == null) return previous;
  return {
    ...previous,
    ...(prompt == null ? {} : { prompt_tokens: prompt }),
    ...(completion == null ? {} : { completion_tokens: completion }),
    ...(cached == null ? {} : { cached_tokens: cached }),
    ...(reasoning == null ? {} : { completion_tokens_details: { reasoning_tokens: reasoning } }),
  };
}

export function normalizeUsage(value: unknown): Usage | null {
  const usage = mergeChatUsage(null, value);
  if (usage === null) return null;
  const { prompt_tokens: prompt, completion_tokens: completion } = usage;
  const read = usage.cached_tokens ?? 0;
  const cached = prompt === undefined ? read : Math.min(read, prompt);
  return {
    inputTokens: prompt === undefined ? 0 : prompt - cached,
    outputTokens: completion ?? 0,
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    reasoningTokens: usage.completion_tokens_details?.reasoning_tokens ?? 0,
    ...(prompt === undefined || completion === undefined ? { incomplete: true } : {}),
  };
}

// Tanto o envelope quanto a escolha podem carregar a falha, inclusive
// junto de um finish_reason aparentemente bem-sucedido.
export function chatDiagnostic(chunk: Record<string, unknown>): unknown {
  if (chunk.error != null) return chunk.error;
  if (chunk.type === "error") return chunk;
  if (Array.isArray(chunk.choices)) {
    for (const raw of chunk.choices) {
      const choice = record(raw);
      const error = choice.error ?? record(choice.delta).error ?? record(choice.message).error;
      if (error != null) return error;
      if (choice.finish_reason === "error") return choice;
    }
  }
  return null;
}

export function requireFinish(reason: unknown, usage: Usage | null): string {
  if (typeof reason !== "string" || !reason.trim())
    throw new ChatCompletionsFailure("INCOMPLETE", usage);
  return reason;
}

export function validateArguments(args: unknown, usage: Usage | null): string {
  if (typeof args !== "string" || parseChatJson(args) === null)
    throw new ChatCompletionsFailure("INVALID_TOOL_CALL", usage);
  return args;
}

// SyntaxError pode citar bytes do corpo. Um valor nulo é inválido tanto
// como envelope JSON quanto como evento SSE e será rejeitado com causa local.
export function parseChatJson(data: string): unknown {
  try {
    return parseJsonPreservingNumbers(data);
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error;
    return null;
  }
}

interface SseFrame {
  readonly complete: boolean;
  readonly data: string;
  readonly lines: readonly string[];
  readonly openLine: string | undefined;
}

export function* sseFrames(body: Uint8Array | string, completeOnly = false): Generator<SseFrame> {
  // SSE aceita LF, CRLF e CR inclusive em blocos adjacentes.
  const text = typeof body === "string" ? body : new TextDecoder().decode(body);
  const blocks = text.replace(/\r\n?/gu, "\n").split("\n\n");
  for (const [index, block] of blocks.entries()) {
    const complete = index < blocks.length - 1;
    if (completeOnly && !complete) break;
    const lines = block.split("\n");
    const data = lines
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    const openLine = complete || block.endsWith("\n") ? undefined : lines.at(-1);
    yield { complete, data, lines, openLine };
  }
}

// ADR 0005, #567. Apenas a recuperação dos bytes parciais de um corte
// tolera o último evento quebrado. Um corpo normal falha em vez de ocultar
// JSON inválido. Conserve os eventos legíveis anteriores para deltas e uso.
export function parseSse(
  body: Uint8Array | string,
  parse: (value: string) => unknown = (value) => JSON.parse(value) as unknown,
  options: { readonly tolerateTruncatedTail?: boolean; readonly completeOnly?: boolean } = {},
): unknown[] {
  const chunks: unknown[] = [];
  for (const { data } of sseFrames(body, options.completeOnly)) {
    if (!data) continue;
    if (data === "[DONE]") break;
    if (options.tolerateTruncatedTail !== true) {
      chunks.push(parse(data));
      continue;
    }
    try {
      chunks.push(parse(data));
    } catch {
      // Interrupted read only: nothing after this block
      // could be valid either, so stop here instead of skipping ahead.
      break;
    }
  }
  return chunks;
}

function parseChatEnvelope(text: string): Record<string, unknown> | null {
  const parsed = text.trimStart().startsWith("{") ? parseChatJson(text) : null;
  return parsed === null ? null : record(parsed);
}

export function* chatChunks(body: Uint8Array): Iterable<unknown> {
  const text = new TextDecoder().decode(body);
  const envelope = parseChatEnvelope(text);
  if (envelope !== null) {
    // Alguns provedores devolvem um envelope de erro JSON mesmo para
    // stream:true. Aproveite só o diagnóstico e a medição.
    const fault = chatDiagnostic(envelope);
    if (fault != null)
      throw new ChatCompletionsFailure("ERROR", normalizeUsage(envelope.usage), fault);
    throw new ChatCompletionsFailure("INVALID_STREAM", normalizeUsage(envelope.usage));
  }
  let hasSseField = false;
  let ended = false;
  for (const { complete, data, lines, openLine } of sseFrames(text)) {
    hasSseField ||= lines.some(
      (line) => line.length > 0 && /^(?:data|event|id|retry)?(?::|$)/u.test(line),
    );
    const namedError = lines.some(
      (line) => line.startsWith("event:") && line.slice(6).trim() === "error",
    );
    if (!complete) {
      // Até um campo data vazio aguarda o delimitador. Uma extensão já
      // encerrada, como "dat", não é um prefixo de campo cortado.
      const hasData = lines.some((line) => line === "data" || line.startsWith("data:"));
      const openData = openLine !== undefined && openLine !== "" && "data".startsWith(openLine);
      if (hasData || openData || namedError) yield null;
      continue;
    }
    if (!data || data === "[DONE]") {
      if (namedError) yield { error: {} };
      if (data) ended = true;
      continue;
    }
    const event = parseChatJson(data);
    const chunk = record(event);
    if (namedError) yield { error: chunk.error ?? chunk, usage: chunk.usage };
    else if (ended && chatDiagnostic(chunk) == null) yield null;
    else yield event;
  }
  if (!hasSseField && text.trim() !== "") throw new ChatCompletionsFailure("INVALID_STREAM", null);
}

// O erro de rede continua sendo a causa. Os contadores ficam privados e
// nunca reativam o caminho de exibição de deltas em um prazo esgotado.
const interruptedChatUsage = new WeakMap<Error, Usage | null>();
// Fetch pode lançar a mesma instância em leituras concorrentes. A medição
// observada pelo modelo pertence à chamada, nunca ao Error compartilhado.
const fetchReadScope = new AsyncLocalStorage<WeakMap<Error, Usage | null>>();
const unobservedFetchReads = new WeakMap<Error, Usage | null>();

function fetchReads(): WeakMap<Error, Usage | null> {
  return fetchReadScope.getStore() ?? unobservedFetchReads;
}

export function recordChatFetchReadFailure(error: Error, body?: Uint8Array): void {
  fetchReads().set(error, body === undefined ? null : completeChatUsage(body));
}

export function isChatFetchReadFailure(error: unknown): boolean {
  return error instanceof Error && fetchReads().has(error);
}

export function observeChatFailureUsage<T>(complete: () => T) {
  const reads = new WeakMap<Error, Usage | null>();
  return {
    pending: fetchReadScope.run(reads, complete),
    failureUsage: (error: unknown) => chatFailureUsage(error, reads),
  };
}

export function recordInterruptedChatUsage(error: Error, body: Uint8Array, ok: boolean): void {
  // Em outros status, conserve a recuperação anterior para resets de SSE.
  interruptedChatUsage.set(error, ok ? completeChatUsage(body) : framedChatUsage(body, false));
}

export function requestTimeout(body?: Uint8Array): Error {
  const error = new Error("REQUEST_TIMEOUT");
  if (body !== undefined) recordInterruptedChatUsage(error, body, true);
  return error;
}

export function chatFailureUsage(error: unknown, reads = fetchReads()): Usage | null {
  if (error instanceof ChatCompletionsFailure) return error.usage;
  if (!(error instanceof Error) || error instanceof StreamAbortedError) return null;
  if (error instanceof ProviderCallFailed && error.statusCode !== undefined) return null;
  const fromFetch = reads.get(error);
  if (fromFetch !== undefined) return fromFetch;
  const measured = interruptedChatUsage.get(error);
  if (measured !== undefined) return measured;
  // Um port de Chat externo também pode devolver bytes limitados num erro
  // próprio, inclusive congelado. Nenhum campo do corpo inventa o status HTTP.
  if (!hasPartialBody(error) || !(error.partialBody instanceof Uint8Array)) return null;
  return completeChatUsage(error.partialBody);
}

function completeChatUsage(body: Uint8Array): Usage | null {
  const text = new TextDecoder().decode(body);
  const envelope = parseChatEnvelope(text);
  return envelope === null ? framedChatUsage(text, true) : normalizeUsage(envelope.usage);
}

function framedChatUsage(body: Uint8Array | string, completeOnly: boolean): Usage | null {
  // Um evento completo inválido não impede recuperar os contadores de
  // um próximo evento completo. O transporte continua devolvendo a falha.
  const chunks = parseSse(body, completeOnly ? parseChatJson : parseJsonPreservingNumbers, {
    tolerateTruncatedTail: true,
    completeOnly,
  });
  let usage: ChatUsage | null = null;
  for (const chunk of chunks) usage = mergeChatUsage(usage, record(chunk).usage);
  return normalizeUsage(usage);
}
