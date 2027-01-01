import { parseJsonPreservingNumbers } from "../serialization/json-numbers.js";

// Pular uma string sem alocar o texto. Validar seus escapes e controles
// evita tratar uma string truncada ou uma chave aparente como dado válido.
function endOfString(raw: string, index: number): number {
  const escape = /(?:["\\/bfnrt]|u[\da-fA-F]{4})/uy;
  while (index < raw.length) {
    if (raw.charCodeAt(index) < 32) return -1;
    const character = raw[index++];
    if (character === '"') return index;
    if (character === "\\") {
      escape.lastIndex = index;
      if (!escape.test(raw)) return -1;
      index = escape.lastIndex;
    }
  }
  return -1;
}

type Position = "root" | "firstKey" | "key" | "colon" | "firstItem" | "value" | "after";

/** Reconhece só um objeto JSON completo sem resume_record no primeiro nível.
 * A pilha de delimitadores evita impor o limite de profundidade da versão 1
 * ao legado. Uma chave real já basta para exigir validação, inclusive em
 * documento truncado, sem precisar percorrer o restante do valor. */
export function isLegacyPause(raw: unknown): boolean {
  if (raw === null) return true;
  if (typeof raw !== "string") return false;
  const tokens =
    /[ \r\n\t]+|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}[\],:"]/uy;
  const ends: string[] = [];
  let position: Position = "root";
  while (tokens.lastIndex < raw.length) {
    const token = tokens.exec(raw)?.[0];
    if (!token) return false;
    if (/^\s/u.test(token)) continue;
    if (position === "root" && token !== "{") return false;
    if (token === "}" || token === "]") {
      if (position !== "after" && position !== "firstItem" && position !== "firstKey") return false;
      if (ends.pop() !== token) return false;
      position = "after";
    } else if (position === "after") {
      if (token !== "," || ends.length === 0) return false;
      position = ends.at(-1) === "}" ? "key" : "value";
    } else if (position === "colon") {
      if (token !== ":") return false;
      position = "value";
    } else if (token === '"') {
      const start = tokens.lastIndex - 1;
      const end = endOfString(raw, tokens.lastIndex);
      if (end < 0) return false;
      tokens.lastIndex = end;
      if (position === "key" || position === "firstKey") {
        // Uma letra ASCII ocupa no máximo seis caracteres em JSON (\uXXXX).
        if (
          ends.length === 1 &&
          end - start <= 2 + 6 * "resume_record".length &&
          parseJsonPreservingNumbers(raw.slice(start, end)) === "resume_record"
        )
          return false;
        position = "colon";
      } else position = "after";
    } else if (position === "key" || position === "firstKey" || token === "," || token === ":") {
      return false;
    } else if (token === "{" || token === "[") {
      ends.push(token === "{" ? "}" : "]");
      position = token === "{" ? "firstKey" : "firstItem";
    } else position = "after";
  }
  return ends.length === 0 && position === "after";
}
