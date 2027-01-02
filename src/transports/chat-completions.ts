import { systemPromptText } from "../context/system-prompt.js";
import { stringifyJsonPreservingNumbers } from "../serialization/json-numbers.js";
import { ChatCompletionsFailure } from "./errors.js";
import {
  chatDiagnostic,
  normalizeUsage,
  requireFinish,
  validateArguments,
} from "./stream-integrity.js";
import type {
  BuildKwargsOptions,
  ChatKwargs,
  FinishReason,
  NormalizedResponse,
  ToolCall,
  Usage,
} from "./types.js";

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function field(value: unknown, key: string): unknown {
  return record(value)[key];
}

function deepCopy<T>(value: T): T {
  return structuredClone(value);
}

function cleanAssistant(message: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const result: Record<string, unknown> = {
    role: "assistant",
    content: message.content ?? null,
  };
  const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  if (rawCalls.length > 0) {
    result.tool_calls = rawCalls.map((raw) => {
      const call = record(raw);
      const fn = record(call.function);
      const argumentsValue = fn.arguments;
      return {
        id: call.id,
        type: "function",
        function: {
          name: fn.name,
          arguments:
            typeof argumentsValue === "string"
              ? argumentsValue
              : stringifyJsonPreservingNumbers(argumentsValue || {}),
        },
      };
    });
  }
  return result;
}

function convertMessages(
  messages: readonly Readonly<Record<string, unknown>>[],
): Record<string, unknown>[] {
  return messages.map((message) => {
    const role = message.role;
    if (role === "assistant") return cleanAssistant(message);
    if (role === "tool") {
      return {
        role: "tool",
        tool_call_id: message.tool_call_id,
        content: message.content || "",
      };
    }
    if (role === "system") return { role: "system", content: message.content || "" };
    const content = message.content;
    return {
      role: "user",
      content: Array.isArray(content) ? deepCopy(content) : content || "",
    };
  });
}

function finishReason(value: string): FinishReason {
  if (value === "pause") return "pause";
  if (value === "length" || value === "content_filter") return value;
  if (value === "tool_calls" || value === "function_call") return "tool_calls";
  return "stop";
}

function normalizeToolCalls(value: unknown, usage: Usage | null): ToolCall[] {
  if (!Array.isArray(value)) return [];
  return value.map((raw) => {
    const call = record(raw);
    const fn = record(call.function);
    const args = validateArguments(fn.arguments, usage);
    return {
      id: typeof call.id === "string" ? call.id : null,
      name: typeof fn.name === "string" ? fn.name : "",
      arguments: args,
      providerData: null,
    };
  });
}

// O cliente conhece o perfil canônico tanto no chat quanto no título/resumo.
// Não inferir o provedor pelo ID do modelo ou pela URL (que admite override).
export function chatCompletionsBody(provider: string | undefined, body: ChatKwargs): ChatKwargs {
  if (provider !== "openai" || body.model !== "gpt-6-luna") return body;

  // https://developers.openai.com/api/docs/models/gpt-6-luna (2026-12-31)
  const usesTools =
    (Array.isArray(body.tools) && body.tools.length > 0) || body.tool_choice != null;
  const effort = body.reasoning_effort ?? "none";
  if (usesTools && effort !== "none") {
    throw new Error("OpenAI gpt-6-luna requires reasoning_effort=none for Chat Completions tools");
  }
  const { max_tokens: limit, ...request } = body;
  return {
    ...request,
    ...(limit !== undefined && request.max_completion_tokens === undefined
      ? { max_completion_tokens: limit }
      : {}),
    reasoning_effort: effort,
  };
}

export class ChatCompletionsTransport {
  buildKwargs(options: BuildKwargsOptions): ChatKwargs {
    const messages: Record<string, unknown>[] = [];
    // Issue #586: this transport never changes shape (still one `role:
    // "system"` message with a string `content`) -- a caller that passes
    // the three bands (chat.ts/dashboard.ts's ConversationRuntime, wired
    // for the Anthropic route) gets flattened here instead of a raw object
    // leaking into the wire, exactly like every plain-string caller before
    // this issue.
    const systemText =
      options.system === null || options.system === undefined
        ? undefined
        : systemPromptText(options.system);
    if (systemText) messages.push({ role: "system", content: systemText });
    messages.push(...convertMessages(options.messages));
    const result: Record<string, unknown> = { model: options.model, messages };
    if (options.maxTokens !== undefined && options.maxTokens !== null)
      result.max_tokens = options.maxTokens;
    if (options.temperature !== undefined && options.temperature !== null)
      result.temperature = options.temperature;
    if (options.effort !== undefined && options.effort !== null)
      result.reasoning_effort = options.effort;
    if (options.tools && options.tools.length > 0) result.tools = deepCopy(options.tools);
    if (options.toolChoice !== undefined && options.toolChoice !== null) {
      result.tool_choice = {
        type: "function",
        function: { name: options.toolChoice },
      };
    }
    return result;
  }

  normalizeResponse(raw: unknown): NormalizedResponse {
    const usage = normalizeUsage(field(raw, "usage"));
    const diagnostic = chatDiagnostic(record(raw));
    if (diagnostic != null) throw new ChatCompletionsFailure("ERROR", usage, diagnostic);
    const choices = field(raw, "choices");
    if (!Array.isArray(choices) || choices.length === 0)
      throw new ChatCompletionsFailure("INVALID_RESPONSE", usage);
    const choice = record(choices[0]);
    const reason = requireFinish(choice.finish_reason, usage);
    const message = record(choice.message);
    // #1175. Uma alegação vinda junto de ferramentas truncadas não pode
    // voltar ao histórico como se fosse um corte puramente textual.
    if (reason === "length" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0)
      return {
        content: null,
        finishReason: reason,
        toolCalls: [],
        reasoning: null,
        usage,
        providerData: null,
      };
    const toolCalls =
      reason === "content_filter" ? [] : normalizeToolCalls(message.tool_calls, usage);
    return {
      content: typeof message.content === "string" ? message.content : null,
      finishReason: finishReason(reason),
      toolCalls,
      reasoning:
        typeof message.reasoning_content === "string" && message.reasoning_content
          ? message.reasoning_content
          : null,
      usage,
      providerData: null,
    };
  }
}
