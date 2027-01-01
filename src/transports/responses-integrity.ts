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
    (item.call_id !== undefined && (typeof item.call_id !== "string" || !item.call_id.trim())) ||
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

type Lookup = (entry: Placed) => Placed | undefined;

// Cada chave identifica um item, ou null se aparecer mais de uma vez.
// A consulta só acusa a ambiguidade quando há vínculo com uma chamada.
function indexItems(items: readonly Placed[]): Lookup {
  const positions = new Map<number, Placed | null>();
  const ids = new Map<unknown, Placed | null>();
  const callIds = new Map<unknown, Placed | null>();

  function add<K>(index: Map<K, Placed | null>, key: K | undefined, entry: Placed) {
    if (key !== undefined) index.set(key, index.has(key) ? null : entry);
  }

  for (const entry of items) {
    add(positions, entry.position, entry);
    add(ids, entry.item.id, entry);
    add(callIds, entry.item.call_id, entry);
  }

  return ({ item, position }) => {
    const matches = [
      position === undefined ? undefined : positions.get(position),
      ids.get(item.id),
      callIds.get(item.call_id),
    ];
    let match: Placed | undefined;
    for (const candidate of matches) {
      if (candidate === undefined) continue;
      if (candidate === null || (match !== undefined && match !== candidate))
        throw invalidResponsesStream();
      match = candidate;
    }
    return match;
  };
}

function checkCalls(items: readonly Placed[], same: Lookup, other: Lookup): void {
  for (const call of items) {
    if (call.item.type !== "function_call") continue;
    same(call);
    const peer = other(call);
    if (peer === undefined) continue;
    if (contradicts(call, peer)) throw invalidResponsesStream();

    // O par pode completar uma identidade parcial. As chaves adicionais
    // também precisam apontar só para esses dois itens, mesmo sem tipo.
    same(peer);
    other(peer);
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
  const findReady = indexItems(done);
  const findFinal = indexItems(final);
  checkCalls(done, findReady, findFinal);
  checkCalls(final, findFinal, findReady);
}
