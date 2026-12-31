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

const isCall = ({ item }: Placed): boolean => item.type === "function_call";

function declaredTwice(left: unknown, right: unknown): boolean {
  return left !== undefined && left === right;
}

function diverges(left: unknown, right: unknown): boolean {
  return left !== undefined && right !== undefined && left !== right;
}

// Duas entradas da mesma representação nunca podem dividir identidade ou
// posição quando uma delas é chamada.
function repeated(left: Placed, right: Placed): boolean {
  if (!isCall(left) && !isCall(right)) return false;
  return (
    declaredTwice(left.position, right.position) ||
    declaredTwice(left.item.id, right.item.id) ||
    (isCall(left) && isCall(right) && declaredTwice(left.item.call_id, right.item.call_id))
  );
}

// O item pronto e o final são a mesma chamada quando dividem posição ou ID;
// nesse caso, nada do que os dois declaram pode divergir.
function contradicts(ready: Placed, final: Placed): boolean {
  if (!isCall(ready) && !isCall(final)) return false;
  const related =
    declaredTwice(ready.position, final.position) ||
    declaredTwice(ready.item.id, final.item.id) ||
    declaredTwice(ready.item.call_id, final.item.call_id);
  return (
    related &&
    ["type", "id", "call_id", "name", "arguments"].some((field) =>
      diverges(ready.item[field], final.item[field]),
    )
  );
}

function hasRepetition(items: readonly Placed[]): boolean {
  return items.some((left, i) => items.slice(i + 1).some((right) => repeated(left, right)));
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
  const done = ready.map(({ item, index, itemId }): Placed => {
    const value = record(item);
    return {
      item: value.id === undefined && itemId !== undefined ? { ...value, id: itemId } : value,
      position: typeof index === "number" ? index : undefined,
    };
  });
  const final = output.map((item, position): Placed => ({ item: record(item), position }));
  if (
    hasRepetition(done) ||
    hasRepetition(final) ||
    done.some((left) => final.some((right) => contradicts(left, right)))
  )
    throw invalidResponsesStream();
}
