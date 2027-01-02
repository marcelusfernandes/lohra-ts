import { JsonFloat } from "../serialization/json-numbers.js";
import { ChatCompletionsFailure } from "./errors.js";
import {
  chatDiagnostic,
  mergeChatUsage,
  normalizeUsage,
  requireFinish,
} from "./stream-integrity.js";
import type { PartialStream, StreamCallbacks } from "./types.js";

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

interface Slot {
  id: string | null;
  name: string;
  arguments: string;
}

export function assembleStreamedResponse(
  chunks: Iterable<unknown>,
  callbacks: StreamCallbacks = {},
): Record<string, unknown> {
  const content: string[] = [];
  const slots = new Map<unknown, Slot>();
  const order: unknown[] = [];
  let finishReason: string | null = null;
  let usage = null;
  let conflictingCall = false;
  let failure: unknown = null;
  let invalid = false;

  for (const rawChunk of chunks) {
    const chunk = record(rawChunk);
    usage = mergeChatUsage(usage, chunk.usage);
    // A medição pode vir depois do erro. Uma falha declarada continua
    // valendo mesmo se chegar um término aparentemente válido depois.
    failure ??= chatDiagnostic(chunk);
    if (failure != null) continue;
    if (!Array.isArray(chunk.choices) || chunk.choices.length === 0) {
      if (chunk.usage == null) invalid = true;
      continue;
    }
    if (finishReason !== null) invalid = true;
    if (invalid) continue;
    const choice = record(chunk.choices[0]);
    const delta = record(choice.delta);
    if (typeof delta.content === "string" && delta.content) {
      content.push(delta.content);
      callbacks.onText?.(delta.content);
    }
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content)
      callbacks.onReasoning?.(delta.reasoning_content);

    const rawCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    for (const rawCall of rawCalls) {
      const call = record(rawCall);
      let key = call.index instanceof JsonFloat ? call.index.value : (call.index ?? call.id);
      if (key === null || key === undefined) key = order.at(-1) ?? 0;
      if (!slots.has(key)) {
        slots.set(key, { id: null, name: "", arguments: "" });
        order.push(key);
      }
      const slot = slots.get(key);
      if (slot === undefined) throw new Error("stream slot disappeared");
      const fn = record(call.function);
      if (typeof call.id === "string" && call.id) {
        if (slot.id && slot.id !== call.id) conflictingCall = true;
        slot.id = call.id;
      }
      if (typeof fn.name === "string" && fn.name) {
        if (slot.name && slot.name !== fn.name) conflictingCall = true;
        slot.name = fn.name;
      }
      if (typeof fn.arguments === "string" && fn.arguments) slot.arguments += fn.arguments;
    }
    if (typeof choice.finish_reason === "string" && choice.finish_reason)
      finishReason = choice.finish_reason;
  }

  const measured = normalizeUsage(usage);
  if (failure != null) throw new ChatCompletionsFailure("ERROR", measured, failure);
  if (invalid) throw new ChatCompletionsFailure("INVALID_STREAM", measured);
  const reason = requireFinish(finishReason, measured);
  const message: Record<string, unknown> = {
    role: "assistant",
    content: content.join("") || null,
  };
  const toolCalls = order.flatMap((key) => {
    const slot = slots.get(key);
    return slot?.id && slot.name && slot.arguments
      ? [
          {
            id: slot.id,
            type: "function",
            function: { name: slot.name, arguments: slot.arguments },
          },
        ]
      : [];
  });
  const toolFinish = reason === "tool_calls" || reason === "function_call";
  if (toolFinish && (conflictingCall || toolCalls.length === 0 || toolCalls.length !== slots.size))
    throw new ChatCompletionsFailure("INVALID_TOOL_CALL", measured);
  if (slots.size > 0 && !toolFinish) {
    // O texto de um lote truncado não é uma resposta para a retomada (#1175).
    if (reason === "length") message.content = null;
    const label = ["stop", "length", "content_filter", "pause"].includes(reason) ? reason : "other";
    callbacks.onWarning?.(
      `discarding ${String(slots.size)} orphaned tool-call stream slot(s); finish_reason=${JSON.stringify(label)}`,
    );
  } else if (toolCalls.length > 0) {
    message.tool_calls = toolCalls;
  }
  return {
    choices: [{ message, finish_reason: reason }],
    usage,
  };
}

// ADR 0005. Um cancelamento reconstitui apenas deltas e contadores.
// Não fabrique um término para passar pela validação de uma resposta.
export function chatPartial(chunks: readonly unknown[], callbacks: StreamCallbacks): PartialStream {
  const text: string[] = [];
  let reasoningChars = 0;
  let toolArgumentChars = 0;
  let usage = null;
  for (const raw of chunks) {
    const chunk = record(raw);
    usage = mergeChatUsage(usage, chunk.usage);
    if (chatDiagnostic(chunk) != null || !Array.isArray(chunk.choices)) continue;
    const delta = record(record(chunk.choices[0]).delta);
    if (typeof delta.content === "string" && delta.content) {
      text.push(delta.content);
      callbacks.onText?.(delta.content);
    }
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
      reasoningChars += delta.reasoning_content.length;
      callbacks.onReasoning?.(delta.reasoning_content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const args = record(record(call).function).arguments;
        if (typeof args === "string") toolArgumentChars += args.length;
      }
    }
  }
  return { text: text.join(""), reasoningChars, toolArgumentChars, usage: normalizeUsage(usage) };
}
