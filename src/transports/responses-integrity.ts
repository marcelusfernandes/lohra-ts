import { invalidResponsesStream } from "./responses.js";

type Item = Record<string, unknown>;

/** Um `response.output_item.done`, com o que o evento declara fora do item. */
export interface ReadyItem {
  readonly item: unknown;
  readonly index: unknown;
  readonly itemId: unknown;
}

interface Placed {
  readonly item: Item;
  readonly position: number | undefined;
}

function record(value: unknown): Item {
  return typeof value === "object" && value !== null ? (value as Item) : {};
}

function diverges(left: unknown, right: unknown): boolean {
  return left !== undefined && right !== undefined && left !== right;
}

function place(value: unknown, index: unknown, itemId?: unknown): Placed {
  const item = record(value);
  const position = index === undefined ? item.output_index : index;
  if (
    diverges(index, item.output_index) ||
    (position !== undefined &&
      (typeof position !== "number" || !Number.isSafeInteger(position) || position < 0))
  )
    throw invalidResponsesStream();
  return {
    item: item.id === undefined && itemId !== undefined ? { ...item, id: itemId } : item,
    position,
  };
}

function contradicts(call: Placed, other: Placed): boolean {
  return (
    diverges(call.position, other.position) ||
    ["type", "id", "call_id", "name", "arguments"].some((field) =>
      diverges(call.item[field], other.item[field]),
    )
  );
}

// Indexar só as chamadas permite conferir cada item, inclusive mensagens,
// contra no máximo três chamadas, sem comparar todos os pares do lote.
function checkCalls(source: readonly Placed[], other: readonly Placed[]): void {
  const positions = new Map<number, Placed>();
  const ids = new Map<unknown, Placed>();
  const callIds = new Map<unknown, Placed>();
  function related({ item, position }: Placed) {
    return [
      position === undefined ? undefined : positions.get(position),
      ids.get(item.id),
      callIds.get(item.call_id),
    ];
  }

  for (const call of source) {
    const { item, position } = call;
    if (item.type !== "function_call") continue;
    if (related(call).some(Boolean)) throw invalidResponsesStream();
    if (position !== undefined) positions.set(position, call);
    if (item.id !== undefined) ids.set(item.id, call);
    if (item.call_id !== undefined) callIds.set(item.call_id, call);
  }
  for (const entry of source) {
    if (entry.item.type !== "function_call" && related(entry).some(Boolean))
      throw invalidResponsesStream();
  }
  for (const entry of other) {
    if (related(entry).some((call) => call !== undefined && contradicts(call, entry)))
      throw invalidResponsesStream();
  }
}

/**
 * Recusa o lote concluído em que uma chamada de ferramenta é repetida ou
 * contraditória (#1191). `output` é a saída final declarada pelo provedor;
 * vazia quando o cliente vai usar os itens prontos como fallback.
 */
export function assertUnambiguousCalls(
  ready: readonly ReadyItem[],
  output: readonly unknown[],
): void {
  const done = ready.map(({ item, index, itemId }) => place(item, index, itemId));
  const final = output.map((item, position) => place(item, position));
  checkCalls(done, final);
  checkCalls(final, done);
}
