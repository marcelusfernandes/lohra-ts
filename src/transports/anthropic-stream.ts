import { AsyncLocalStorage } from "node:async_hooks";
import {
  mergeAnthropicUsage,
  normalizeAnthropicUsage,
  type AnthropicMessagesTransport,
} from "./anthropic-messages.js";
import {
  AnthropicMessagesFailure,
  StreamAbortedError,
  anthropicPartialUsage,
  hasPartialBody,
  partialFromNormalized,
  replayAnthropicText,
  withTextTracking,
} from "./errors.js";
import { parseChatJson, sseFrames } from "./stream-integrity.js";
import type { PartialStream, StreamCallbacks, Usage } from "./types.js";

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  return object(value) ? value : {};
}

function diagnostic(event: Record<string, unknown>): unknown {
  return event.type === "error" ? (event.error ?? event) : null;
}

function envelope(text: string): Record<string, unknown> | null {
  if (!text.trimStart().startsWith("{")) return null;
  const parsed = parseChatJson(text);
  return object(parsed) ? parsed : null;
}

function isToolBlock(block: Record<string, unknown>): boolean {
  return block.type === "tool_use" || block.type === "server_tool_use";
}

function isStoppedWithoutDispatch(reason: unknown): boolean {
  return (
    reason === "max_tokens" ||
    reason === "model_context_window_exceeded" ||
    reason === "refusal" ||
    reason === "pause_turn"
  );
}

function validatedToolInput(value: unknown, usage: Usage | null): Record<string, unknown> {
  if (!object(value)) throw new AnthropicMessagesFailure("INVALID_TOOL_CALL", usage);
  return value;
}

export function anthropicResponse(body: Uint8Array): Record<string, unknown> {
  const message = envelope(new TextDecoder().decode(body));
  if (message === null) throw new AnthropicMessagesFailure("INVALID_RESPONSE", null);
  const usage = normalizeAnthropicUsage(message.usage);
  const fault = diagnostic(message);
  if (fault != null) throw new AnthropicMessagesFailure("ERROR", usage, fault);
  if (!Array.isArray(message.content))
    throw new AnthropicMessagesFailure("INVALID_RESPONSE", usage);
  if (!isStoppedWithoutDispatch(message.stop_reason)) {
    for (const raw of message.content) {
      const block = record(raw);
      if (isToolBlock(block) && block.input !== undefined) validatedToolInput(block.input, usage);
    }
  }
  return message;
}

const messageEvents = new Set([
  "message_start",
  "message_delta",
  "message_stop",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
]);

function knownEventType(type: unknown): boolean {
  return (
    typeof type === "string" && (type === "ping" || type === "error" || messageEvents.has(type))
  );
}

function matchingEventType(name: string | undefined, type: unknown): boolean {
  return !name || name === type || (!knownEventType(name) && !knownEventType(type));
}

function* streamEvents(
  body: Uint8Array | string,
  partialTail = false,
): Iterable<Record<string, unknown> | null> {
  for (const { complete, data, lines, openLine } of sseFrames(body)) {
    const named = lines
      .filter((line) => line.startsWith("event:"))
      .map((line) => line.slice(6).trim());
    const namedError = named.includes("error");
    const namedMessage = named.some((type) => messageEvents.has(type));
    if (!complete && !partialTail) {
      const hasData = lines.some((line) => line === "data" || line.startsWith("data:"));
      const openData = openLine !== undefined && openLine !== "" && "data".startsWith(openLine);
      if (hasData || openData || namedError || namedMessage) yield null;
      continue;
    }
    if (!data && (partialTail || (!namedError && !namedMessage))) continue;
    const parsed = data ? parseChatJson(data) : null;
    if (partialTail && parsed === null) {
      yield null;
    } else if (namedError) {
      const event = record(parsed);
      // Alguns provedores usam o próprio código de erro como tipo do
      // payload. Um tipo de evento conhecido ainda precisa corresponder.
      yield knownEventType(event.type) && event.type !== "error"
        ? null
        : { ...event, type: "error", error: event.error ?? event };
    } else {
      yield object(parsed) && matchingEventType(named.at(-1), parsed.type) ? parsed : null;
    }
  }
}

function readSse(text: string) {
  let usage = {};
  let fault: unknown = null;
  let stopped = false;
  let reason: unknown = null;
  let invalid = false;
  const chunks: Record<string, unknown>[] = [];
  for (const event of streamEvents(text)) {
    if (event === null) {
      invalid = true;
      continue;
    }
    usage = mergeEventUsage(usage, event);
    fault ??= diagnostic(event);
    if (typeof event.type !== "string" || !messageEvents.has(event.type)) continue;
    if (stopped) invalid = true;
    if (event.type === "message_stop") stopped = true;
    if (event.type === "message_delta") reason = record(event.delta).stop_reason ?? reason;
    chunks.push(event);
  }
  const measured = normalizeAnthropicUsage(usage);
  if (fault != null) throw new AnthropicMessagesFailure("ERROR", measured, fault);
  const hasSse = text
    .split(/\r\n?|\n/u)
    .some((line) => line !== "" && /^(?:data|event|id|retry)?(?::|$)/u.test(line));
  if (invalid || (!hasSse && text.trim() !== ""))
    throw new AnthropicMessagesFailure("INVALID_STREAM", measured);
  if (!stopped || typeof reason !== "string" || !reason.trim())
    throw new AnthropicMessagesFailure("INCOMPLETE", measured);
  return { chunks, usage, reason, measured };
}

function mergeEventUsage(
  usage: ReturnType<typeof mergeAnthropicUsage>,
  event: Record<string, unknown>,
) {
  if (event.type === "message_start")
    return mergeAnthropicUsage(usage, record(event.message).usage);
  if (event.type === "message_delta" || event.type === "error")
    return mergeAnthropicUsage(usage, event.usage);
  return usage;
}

interface ContentBlock {
  readonly value: Record<string, unknown>;
  arguments?: string;
  invalidArguments?: true;
}

function appendDelta(block: ContentBlock, delta: Record<string, unknown>): void {
  const fields = {
    text_delta: "text",
    thinking_delta: "thinking",
    signature_delta: "signature",
  } as const;
  const type = delta.type;
  if (type === "input_json_delta") {
    if (typeof delta.partial_json !== "string") block.invalidArguments = true;
    else block.arguments = (block.arguments ?? "") + delta.partial_json;
  } else if (type === "text_delta" || type === "thinking_delta" || type === "signature_delta") {
    const field = fields[type];
    const value = block.value[field];
    const incoming = delta[field];
    if (typeof incoming === "string")
      block.value[field] = (typeof value === "string" ? value : "") + incoming;
  }
}

function contentBlocks(chunks: readonly unknown[]): ContentBlock[] {
  const content = new Map<number, ContentBlock>();
  for (const raw of chunks) {
    const event = record(raw);
    if (event.type === "content_block_start") {
      const index = typeof event.index === "number" ? event.index : content.size;
      const previous = content.get(index);
      const value = { ...record(event.content_block) };
      const duplicateTool =
        previous !== undefined &&
        (isToolBlock(previous.value) ||
          isToolBlock(value) ||
          previous.invalidArguments ||
          previous.arguments !== undefined);
      content.set(index, { value, ...(duplicateTool ? { invalidArguments: true } : {}) });
    } else if (event.type === "content_block_delta") {
      const index = typeof event.index === "number" ? event.index : 0;
      const block = content.get(index) ?? { value: {} };
      appendDelta(block, record(event.delta));
      content.set(index, block);
    }
  }
  return [...content.entries()].sort(([left], [right]) => left - right).map(([, block]) => block);
}

function materialize(block: ContentBlock, measured: Usage | null, partial: boolean) {
  if (!isToolBlock(block.value)) {
    if (!partial && (block.invalidArguments || block.arguments !== undefined))
      throw new AnthropicMessagesFailure("INVALID_TOOL_CALL", measured);
    return block.value;
  }
  const input = block.invalidArguments
    ? null
    : block.arguments
      ? parseChatJson(block.arguments)
      : block.value.input === undefined
        ? {}
        : block.value.input;
  return {
    ...block.value,
    input: partial ? record(input) : validatedToolInput(input, measured),
  };
}

export function anthropicStream(body: Uint8Array, callbacks: StreamCallbacks) {
  const text = new TextDecoder().decode(body);
  const json = envelope(text);
  if (json !== null) {
    const usage = normalizeAnthropicUsage(json.usage);
    const fault = diagnostic(json);
    if (fault != null) throw new AnthropicMessagesFailure("ERROR", usage, fault);
    throw new AnthropicMessagesFailure("INVALID_STREAM", usage);
  }
  const { chunks, usage, reason, measured } = readSse(text);
  const content = contentBlocks(chunks).map((block) =>
    materialize(block, measured, isStoppedWithoutDispatch(reason)),
  );
  replayAnthropicText(chunks, callbacks);
  return { content, stop_reason: reason, usage };
}

export function anthropicPartial(
  body: Uint8Array,
  callbacks: StreamCallbacks,
  transport: AnthropicMessagesTransport,
): PartialStream {
  // No cancelamento aceite a última parte legível, preservando a
  // coerência dos eventos cujos dados ainda podem ser reproduzidos.
  const chunks: Record<string, unknown>[] = [];
  for (const event of streamEvents(body, true)) {
    if (event === null) break;
    chunks.push(event);
  }
  const tracked = withTextTracking(callbacks);
  replayAnthropicText(chunks, tracked.callbacks);
  const content = contentBlocks(chunks).map((block) => materialize(block, null, true));
  return partialFromNormalized(transport.normalizeResponse({ content }), {
    text: tracked.text(),
    usage: anthropicPartialUsage(chunks),
  });
}

// Cada chamada fica com sua própria medição, mesmo se duas leituras
// rejeitarem com a mesma instância de Error.
const interruptedRead = new AsyncLocalStorage<{ usage?: Usage | null }>();

export function observeAnthropicRead<T>(send: () => Promise<T>) {
  const evidence: { usage?: Usage | null } = {};
  return {
    pending: interruptedRead.run(evidence, send),
    failureUsage: (cause: unknown): Usage | null => {
      if (cause instanceof AnthropicMessagesFailure) return cause.usage;
      if (cause instanceof StreamAbortedError) return null;
      if (evidence.usage !== undefined) return evidence.usage;
      return hasPartialBody(cause) && cause.partialBody instanceof Uint8Array
        ? completeAnthropicUsage(cause.partialBody)
        : null;
    },
  };
}

function completeAnthropicUsage(body: Uint8Array): Usage | null {
  const text = new TextDecoder().decode(body);
  const json = envelope(text);
  if (json !== null) return normalizeAnthropicUsage(json.usage);
  let usage = {};
  for (const frame of streamEvents(text)) {
    if (frame !== null) usage = mergeEventUsage(usage, frame);
  }
  return normalizeAnthropicUsage(usage);
}

export function recordAnthropicInterruptedRead(
  responseStatus: number | undefined,
  read: () => Uint8Array,
): void {
  const evidence = interruptedRead.getStore();
  if (evidence && evidence.usage === undefined)
    evidence.usage = responseStatus === 200 ? completeAnthropicUsage(read()) : null;
}
