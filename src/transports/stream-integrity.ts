import { JsonFloat, parseJsonPreservingNumbers } from "../serialization/json-numbers.js";
import { ChatCompletionsFailure } from "./errors.js";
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
  readonly data: string;
  readonly lines: readonly string[];
}

export function* chatChunks(frames: Iterable<SseFrame>, body: Uint8Array): Iterable<unknown> {
  let started = false;
  let ended = false;
  for (const { data, lines } of frames) {
    const namedError = lines.some(
      (line) => line.startsWith("event:") && line.slice(6).trim() === "error",
    );
    if (lines.some((line) => line.trim() && !/^(?:data|event|id|retry)?(:|$)/u.test(line))) {
      if (started) {
        // Sinalize o corte ao montador. Ele ainda conhece o uso anterior.
        yield null;
        return;
      }
      // Alguns provedores devolvem um envelope de erro JSON mesmo para
      // stream:true. Aproveite só o diagnóstico e a medição.
      const raw = record(parseChatJson(new TextDecoder().decode(body)));
      const fault = chatDiagnostic(raw);
      if (fault != null)
        throw new ChatCompletionsFailure("ERROR", normalizeUsage(raw.usage), fault);
      throw new ChatCompletionsFailure("INVALID_STREAM", normalizeUsage(raw.usage));
    }
    if (!data || data === "[DONE]") {
      if (namedError) yield { error: {} };
      if (data) ended = true;
      continue;
    }
    started = true;
    const event = parseChatJson(data);
    const chunk = record(event);
    if (namedError) yield { error: chunk.error ?? chunk, usage: chunk.usage };
    else if (ended && chatDiagnostic(chunk) == null) yield null;
    else yield event;
  }
}
