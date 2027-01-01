import { ProviderCallFailed, withTextTracking } from "./errors.js";
import { assertUnambiguousCalls, type ReadyItem } from "./responses-integrity.js";
import {
  incompleteItem,
  invalidResponsesStream,
  partialResponse,
  refusalItem,
} from "./responses.js";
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

function consistentId(previous: string | undefined, value: unknown): string | undefined {
  if (value === undefined) return previous;
  if (typeof value !== "string" || !value.trim() || (previous !== undefined && value !== previous))
    throw invalidResponsesStream();
  return value;
}

// O ID pode aparecer pela primeira vez durante o progresso ou só no
// término. Um id de item identifica uma posição, nunca o lote inteiro.
function validateEvents(events: readonly Record<string, unknown>[]): void {
  let responseId: string | undefined;
  const items = new Map<number, string>();
  function checkItem(value: unknown, index: unknown, itemId?: unknown): void {
    const item = record(value);
    if (item.error != null) throw invalidResponsesStream();
    responseId = consistentId(responseId, item.response_id);
    const id = consistentId(consistentId(undefined, itemId), item.id);
    if (id === undefined || index === undefined) return;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0)
      throw invalidResponsesStream();
    consistentId(items.get(index), id);
    items.set(index, id);
  }

  let started = false;
  for (const [index, event] of events.entries()) {
    const type = event.type;
    const response = record(event.response);
    responseId = consistentId(responseId, event.response_id);
    responseId = consistentId(responseId, response.id);
    responseId = consistentId(responseId, response.response_id);
    checkItem(event.item, event.output_index, event.item_id);
    if (Array.isArray(response.output)) {
      for (const [i, item] of response.output.entries()) checkItem(item, i);
    }

    if (
      typeof type !== "string" ||
      !type ||
      type.trim() !== type ||
      event.error != null ||
      type === "error" ||
      type === "response.error" ||
      type === "response.cancelled" ||
      type === "response.canceled"
    )
      throw invalidResponsesStream();

    if (type === "response.created" && started) throw invalidResponsesStream();
    if (type.startsWith("response.")) started = true;
    if (
      type === "response.completed" ||
      type === "response.incomplete" ||
      type === "response.failed"
    ) {
      if (index !== events.length - 1) throw invalidResponsesStream();
      if (
        type === "response.completed" &&
        event.status !== undefined &&
        event.status !== "completed"
      )
        throw invalidResponsesStream();
      return;
    }
    if (
      (type === "response.output_item.added" && record(event.item).status === "incomplete") ||
      (event.status !== undefined && event.status !== "in_progress" && event.status !== "queued") ||
      response.error != null ||
      response.incomplete_details != null ||
      (response.status !== undefined &&
        response.status !== "in_progress" &&
        response.status !== "queued")
    )
      throw invalidResponsesStream();
  }
  throw invalidResponsesStream();
}

function refusalEvent(event: Record<string, unknown>): boolean {
  switch (event.type) {
    case "response.refusal.delta":
    case "response.refusal.done":
      return true;
    case "response.content_part.added":
    case "response.content_part.done":
      return record(event.part).type === "refusal";
    case "response.output_item.added":
    case "response.output_item.done":
      return refusalItem(event.item);
    default:
      return false;
  }
}

function replayText(chunks: readonly unknown[], callbacks: StreamCallbacks): void {
  if (!callbacks.onText) return;
  for (const chunk of chunks) {
    const event = record(chunk);
    if (event.type === "response.output_text.delta" && typeof event.delta === "string")
      callbacks.onText(event.delta);
  }
}

// Um item pronto ainda pode pertencer a uma resposta interrompida. Só o
// término do lote autoriza o uso desses itens quando o output vier vazio.
function collect(chunks: readonly unknown[], mode: "normal" | "abort") {
  const done: unknown[] = [];
  let terminal: Record<string, unknown> | undefined;
  for (const raw of chunks) {
    const event = record(raw);
    if (event.type === "response.output_item.done") done.push(event.item);
    if (event.type === "response.completed" || event.type === "response.incomplete") {
      const response = record(event.response);
      terminal =
        event.type === "response.incomplete" ? { ...response, status: "incomplete" } : response;
    }
  }
  const output = terminal?.output;
  return {
    ...terminal,
    ...(mode === "normal" && terminal?.status !== "incomplete" && done.some(incompleteItem)
      ? { status: "incomplete" }
      : {}),
    output: output === undefined || (Array.isArray(output) && output.length === 0) ? done : output,
  };
}

interface SseFrame {
  readonly lines: readonly string[];
  readonly data: string;
}

export function responsesStream(frames: Iterable<SseFrame>, callbacks: StreamCallbacks) {
  const chunks: Record<string, unknown>[] = [];
  let ended = false;
  for (const { data, lines } of frames) {
    const names = lines
      .filter((line) => line.startsWith("event:") || line === "event")
      .map((line) => line.slice(6).trim());
    // Uma sentinela anônima é permitida. Ela nunca pode mascarar um
    // segundo término ou uma falha nomeada, nem mesmo sem dados JSON.
    if (names.length && (!data || data === "[DONE]")) throw invalidResponsesStream();
    if (!data) continue;
    if (ended) throw invalidResponsesStream();
    if (data === "[DONE]") {
      ended = true;
      continue;
    }
    let event: Record<string, unknown>;
    try {
      event = record(JSON.parse(data));
    } catch (error) {
      // SyntaxError pode conter texto da resposta.
      if (error instanceof SyntaxError) throw invalidResponsesStream();
      throw error;
    }
    if (names.some((name) => name !== event.type)) throw invalidResponsesStream();
    chunks.push(event);
  }
  validateEvents(chunks);
  const terminal = chunks.at(-1);
  if (terminal?.type === "response.failed") {
    replayText(chunks, callbacks);
    throw failed(record(terminal.response));
  }
  const response = collect(chunks, "normal");
  // A recusa pode ter aparecido antes do término e sumido do output final.
  // Só após validar o lote decidimos se os deltas podem ser exibidos.
  if (
    completedBatch(chunks, response) &&
    (chunks.some(refusalEvent) || response.output.some(refusalItem))
  ) {
    return { ...response, output: [{ type: "refusal" }] };
  }
  replayText(chunks, callbacks);
  return response;
}

// Só o lote concluído sem corte pode despachar; corte e falha já não
// entregam chamadas e conservam a própria medição.
function completedBatch(
  chunks: readonly Record<string, unknown>[],
  response: ReturnType<typeof collect>,
): response is ReturnType<typeof collect> & { output: readonly unknown[] } {
  const { status, incomplete_details: details, output } = response as Record<string, unknown>;
  if (status !== "completed" || details != null || !Array.isArray(output)) return false;
  if (output.some(incompleteItem)) return false;
  const ready: ReadyItem[] = [];
  let declared: readonly unknown[] = [];
  for (const event of chunks) {
    if (event.type === "response.output_item.done")
      ready.push({ item: event.item, index: event.output_index, itemId: event.item_id });
    const final = record(event.response).output;
    if (event.type === "response.completed" && Array.isArray(final)) declared = final;
  }
  assertUnambiguousCalls(ready, declared);
  return true;
}

// ADR 0005. O cancelamento pode chegar antes do terminal ou após o
// recebimento da medição. Somente o texto já exibido e os contadores saem.
export function responsesPartial(
  chunks: readonly unknown[],
  callbacks: StreamCallbacks,
): PartialStream {
  const tracked = withTextTracking(callbacks);
  replayText(chunks, tracked.callbacks);
  const response = collect(chunks, "abort");
  return partialResponse(response, tracked.text());
}
