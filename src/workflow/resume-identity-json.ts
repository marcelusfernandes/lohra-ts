import { createHash } from "node:crypto";

import {
  JsonFloat,
  JsonInteger,
  parseJsonPreservingNumbers,
  stringifyJsonPreservingNumbers,
} from "../serialization/json-numbers.js";

export type ResumeFault =
  | "raw_required"
  | "invalid_json"
  | "duplicate_key"
  | "number_precision"
  | "limit"
  | "version"
  | "invalid_decision"
  | "missing_reference"
  | "collision"
  | "cycle"
  | "invalid_completion";

export class ResumeInputError extends Error {
  constructor(
    readonly reason: ResumeFault,
    readonly stepId: string | null = null,
  ) {
    super(reason);
  }
}

const MAX_BYTES = 128 * 1024;
const MAX_DEPTH = 32;
const MAX_NUMBER_LENGTH = 256;

// Compara decimais como coeficiente e potência de dez. Aceita 1.0, 1.00 e 1e0,
// mas rejeita o arredondamento silencioso de 1.00000000000000001 para 1.0.
// A distinção de tipos e o sinal de -0.0 ficam com o codec do protocolo.
function decimal(token: string): string {
  const [mantissa = "", power = "0"] = token.replace(/^-/, "").split(/e/iu);
  const [whole = "", fraction = ""] = mantissa.split(".");
  const digits = (whole + fraction).replace(/^0+/u, "");
  if (digits === "") return "0";
  const significant = digits.replace(/0+$/u, "");
  const exponent = Number(power) - fraction.length + digits.length - significant.length;
  return significant + "e" + String(exponent);
}

function checkNumber(token: string): void {
  if (token.length > MAX_NUMBER_LENGTH) throw new ResumeInputError("limit");
  if (!/[.e]/iu.test(token)) return;
  const value = Number(token);
  if (!Number.isFinite(value) || decimal(token) !== decimal(String(value)))
    throw new ResumeInputError("number_precision");
}

// A leitura legada aceita chaves repetidas e números não finitos. Faça estas
// verificações ANTES de perder uma ocorrência ou recursar no parser compartilhado.
// O parser continua responsável pela gramática completa do documento.
function preflight(raw: string, pause: boolean): void {
  const tokens =
    /[ \r\n\t]+|"(?:[^"\\]|\\.)*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}[\],:]/uy;
  const stack: Set<string>[] = [];
  let previous = "";
  let recordValue = false;
  let start = -1;
  while (tokens.lastIndex < raw.length) {
    const token = tokens.exec(raw)?.[0];
    if (!token) throw new ResumeInputError("invalid_json");
    if (/^\s/u.test(token)) continue;
    // Medir desde o primeiro token do valor até o fim do último, incluindo
    // os espaços internos e escapes que o codec eliminaria ao reserializar.
    if (recordValue) {
      start = tokens.lastIndex - token.length;
      recordValue = false;
    }
    if (token === "{" || token === "[") {
      if (stack.length >= MAX_DEPTH) throw new ResumeInputError("limit");
      stack.push(new Set());
    } else if (token === "}" || token === "]") {
      if (!stack.pop()) throw new ResumeInputError("invalid_json");
    } else if (token === ":") {
      const keys = stack.at(-1);
      if (!keys || !previous.startsWith('"')) throw new ResumeInputError("invalid_json");
      const key = parseJsonPreservingNumbers(previous) as string;
      if (keys.has(key)) throw new ResumeInputError("duplicate_key");
      keys.add(key);
      recordValue = pause && stack.length === 1 && key === "resume_record";
    } else if (/^[-0-9]/u.test(token)) checkNumber(token);
    if (start >= 0 && stack.length === 1) {
      if (Buffer.byteLength(raw.slice(start, tokens.lastIndex)) > MAX_RECORD_BYTES)
        throw new ResumeInputError("limit");
      start = -1;
    }
    previous = token;
  }
}

export function readDecision(raw: unknown): unknown {
  return readBoundedJson(raw, MAX_BYTES, false);
}

// A pausa inclui o resumo legado e até duas decisões já expandidas em digests.
export const MAX_RECORD_BYTES = 512 * 1024;
export const MAX_PAUSE_BYTES = 1024 * 1024;
export function readResumePayload(raw: unknown): unknown {
  return readBoundedJson(raw, MAX_PAUSE_BYTES, true);
}

function readBoundedJson(raw: unknown, maxBytes: number, pause: boolean): unknown {
  if (typeof raw !== "string") throw new ResumeInputError("raw_required");
  if (raw.length > maxBytes || Buffer.byteLength(raw) > maxBytes)
    throw new ResumeInputError("limit");
  try {
    preflight(raw, pause);
    return parseJsonPreservingNumbers(raw);
  } catch (error) {
    // SyntaxError do parser pode ecoar um trecho privado.
    if (error instanceof SyntaxError) throw new ResumeInputError("invalid_json");
    throw error;
  }
}

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return (
    typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype
  );
}

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value instanceof JsonInteger || value instanceof JsonFloat || !isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, ordered(value[key])]),
  );
}

export function digest(field: string, value: unknown): string {
  const payload = stringifyJsonPreservingNumbers(["resume", 1, field, ordered(value)]);
  return createHash("sha256").update(payload).digest("hex");
}
