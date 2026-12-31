import { ProviderCallFailed, withTextTracking } from "./errors.js";
import { incompleteItem, invalidResponsesStream, partialResponse } from "./responses.js";
import type { PartialStream, StreamCallbacks } from "./types.js";

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function failed(response: Record<string, unknown>): ProviderCallFailed {
  const error = record(response.error);
  const code = typeof error.code === "string" ? error.code : undefined;
  const message = typeof error.message === "string" ? error.message : "unknown error";
  return new ProviderCallFailed(`Responses API failed: ${code ?? ""} ${message}`.trimEnd(), {
    ...(code === undefined ? {} : { code }),
    payload: response,
  });
}

// Um item pronto ainda pode pertencer a uma resposta interrompida. Só o
// término do lote autoriza o uso desses itens quando o output vier vazio.
function collect(chunks: readonly unknown[], callbacks: StreamCallbacks, mode: "normal" | "abort") {
  const done: unknown[] = [];
  let terminal: Record<string, unknown> | undefined;
  for (const [index, raw] of chunks.entries()) {
    const event = record(raw);
    if (mode === "normal") {
      if (terminal || event.type === "error" || event.type === "response.cancelled")
        throw invalidResponsesStream();
      if (event.type === "response.failed") {
        if (index !== chunks.length - 1) throw invalidResponsesStream();
        throw failed(record(event.response));
      }
    }
    if (event.type === "response.output_text.delta" && typeof event.delta === "string")
      callbacks.onText?.(event.delta);
    if (event.type === "response.output_item.done") done.push(event.item);
    if (event.type === "response.completed" || event.type === "response.incomplete") {
      const response = record(event.response);
      terminal =
        event.type === "response.incomplete" ? { ...response, status: "incomplete" } : response;
    }
  }
  if (mode === "normal" && !terminal) throw invalidResponsesStream();
  const output = terminal?.output;
  return {
    ...terminal,
    ...(mode === "normal" && done.some(incompleteItem) ? { status: "incomplete" } : {}),
    output: output === undefined || (Array.isArray(output) && output.length === 0) ? done : output,
  };
}

interface SseFrame {
  readonly lines: readonly string[];
  readonly data: string;
}

export function responsesStream(frames: Iterable<SseFrame>, callbacks: StreamCallbacks) {
  const chunks: unknown[] = [];
  let ended = false;
  for (const { data, lines } of frames) {
    if (!data) continue;
    if (ended) throw invalidResponsesStream();
    if (data === "[DONE]") {
      ended = true;
      continue;
    }
    let event: unknown;
    try {
      event = JSON.parse(data) as unknown;
    } catch (error) {
      // SyntaxError pode conter texto da resposta.
      if (error instanceof SyntaxError) throw invalidResponsesStream();
      throw error;
    }
    for (const line of lines) {
      if (!line.startsWith("event:")) continue;
      const type = line.slice(6).trim();
      if ((type.startsWith("response.") || type === "error") && type !== record(event).type)
        throw invalidResponsesStream();
    }
    chunks.push(event);
  }
  return collect(chunks, callbacks, "normal");
}

// ADR 0005. O cancelamento pode chegar antes do terminal ou após o
// recebimento da medição. Somente o texto já exibido e os contadores saem.
export function responsesPartial(
  chunks: readonly unknown[],
  callbacks: StreamCallbacks,
): PartialStream {
  const tracked = withTextTracking(callbacks);
  const response = collect(chunks, tracked.callbacks, "abort");
  return partialResponse(response, tracked.text());
}
