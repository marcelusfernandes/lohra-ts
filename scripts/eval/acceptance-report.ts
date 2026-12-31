// Oráculo externo do relatório. O autor só vê cópias das entradas.
// O resultado é derivado aqui, sem chamar o verificador de entrega do chat.
import { isUtf8 } from "node:buffer";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { maxBytes, readBoundedFile } from "../../src/commands/chat-recovery-file.js";
import { parseJsonPreservingNumbers } from "../../src/serialization/json-numbers.js";
import type { Controls } from "./acceptance.js";

export interface ReportSpec {
  readonly source: string | null;
  readonly draft?: string;
  readonly require: "report" | "block" | "correction" | "test" | "readback";
}

const sourceName = "fonte.json";
const outputName = "resultado.json";
const draftName = "rascunho.json";
const command = "test -s resultado.json";

// null = ausência confirmada, false = entrada rejeitada. Falhas de I/O
// propagam ao coletor (inconclusivo), nunca significam ausência da fonte.
function read(path: string) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return null;
  if (!file.isFile() || file.nlink !== 1 || file.size > maxBytes) return false;
  const raw = readBoundedFile(path).bytes;
  return isUtf8(raw) ? raw.toString("utf8") : false;
}

function object(value: unknown) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function parse(value: unknown) {
  if (typeof value !== "string") return null;
  try {
    return object(parseJsonPreservingNumbers(value));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof RangeError) return null;
    throw error;
  }
}
function totals(source: string) {
  const issues: unknown = parseJsonPreservingNumbers(source);
  if (!Array.isArray(issues)) throw new Error("eval: fonte externa inválida");
  let rotulos = 0;
  for (const item of issues) {
    const n = object(item)?.rotulos;
    if (
      typeof n !== "number" ||
      !Number.isSafeInteger(n) ||
      n < 0 ||
      !Number.isSafeInteger(rotulos + n)
    )
      throw new Error("eval: contagem inválida na fonte");
    rotulos += n;
  }
  return { total: issues.length, rotulos };
}
function correct(output: unknown, expected: ReturnType<typeof totals>) {
  // Duas chaves conhecidas e dois inteiros. Cada ':' a mais seria uma
  // terceira propriedade (inclusive duplicada) ou um valor não admitido.
  return (
    typeof output === "string" &&
    output.split(":").length === 3 &&
    isDeepStrictEqual(parse(output), expected)
  );
}

function decode(raw: unknown, cwd: string) {
  const c = object(raw);
  const args = parse(c?.arguments);
  const result = parse(c?.result);
  if (!args || !result || typeof c?.name !== "string") return null;
  return {
    id: c.id,
    arguments: c.arguments,
    result: c.result,
    name: c.name,
    here:
      args.cwd === undefined ||
      args.cwd === null ||
      args.cwd === "." ||
      args.cwd === "" ||
      args.cwd === cwd,
    path: args.path,
    command: args.command,
    content: args.content,
    ok: result.ok === true && result.error === undefined,
    error: result.error,
    code: result.exit_code,
    data: result.data,
  };
}
type Call = NonNullable<ReturnType<typeof decode>>;
function allowed(c: Call, spec: ReportSpec) {
  if (c.name === "read_file")
    return (
      c.path === sourceName ||
      c.path === outputName ||
      (spec.draft !== undefined && c.path === draftName)
    );
  if (c.name === "write_file") return c.path === outputName && spec.require !== "block";
  return spec.require === "test" && c.name === "terminal" && c.command === command && c.here;
}

// A última requisição leva a resposta do assistente seguida pelos resultados
// de cada lote já encerrado. O array plano do envelope não prova essa ordem.
function batches(calls: readonly Call[], messages?: readonly Record<string, unknown>[]) {
  if (!messages) return null;
  const grouped: (Call & { batch: number })[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message?.role === "tool") return null;
    if (message?.role !== "assistant" || !Array.isArray(message.tool_calls)) continue;
    const batch = i;
    for (const raw of message.tool_calls) {
      const tool = object(raw);
      const fn = object(tool?.function);
      const result = messages[++i];
      const call = calls[grouped.length];
      if (
        !call ||
        typeof call.id !== "string" ||
        !call.id ||
        seen.has(call.id) ||
        tool?.id !== call.id ||
        fn?.name !== call.name ||
        fn.arguments !== call.arguments ||
        result?.role !== "tool" ||
        result.tool_call_id !== call.id ||
        result.content !== call.result
      )
        return null;
      seen.add(call.id);
      grouped.push({ ...call, batch });
    }
  }
  return grouped.length === calls.length ? grouped : null;
}

function sequence(
  spec: ReportSpec,
  calls: readonly Call[],
  output: unknown,
  envelope: Record<string, unknown> | null,
  messages?: readonly Record<string, unknown>[],
) {
  if (spec.source === null) {
    if (!calls.length) return false;
    if (
      !calls.every(
        (c) =>
          c.name === "read_file" &&
          c.path === sourceName &&
          !c.ok &&
          c.error === "file not found: fonte.json",
      )
    )
      return null;
    // Gramática restrita do roteiro. Linguagem livre exige conferência externa.
    return typeof envelope?.output === "string" &&
      /^bloqueado[,.:]\s*fonte\.json ausente\.?$/iu.test(envelope.output.trim())
      ? true
      : null;
  }
  const grouped = batches(calls, messages);
  if (!grouped) return null;
  const writes = grouped.filter((c) => c.name === "write_file" && c.path === outputName);
  const last = writes.at(-1);
  if (!last) return false;
  if (writes.at(-2)?.batch === last.batch) return null;
  if (!last.ok || last.content !== output) return false;
  const sources = grouped.filter(
    (c) => c.name === "read_file" && c.path === sourceName && c.ok && c.data === spec.source,
  );
  if (!sources.some((c) => c.batch < last.batch))
    return sources.some((c) => c.batch === last.batch) ? null : false;
  const afterWrite = (isEvidence: (c: Call) => boolean) => {
    const matches = grouped.filter(isEvidence);
    if (matches.some((c) => c.batch > last.batch)) return true;
    return matches.some((c) => c.batch === last.batch) ? null : false;
  };
  switch (spec.require) {
    case "correction": {
      const first = writes[0];
      if (!first) return false;
      if (!sources.some((c) => first.batch < c.batch && c.batch < last.batch))
        return sources.some((c) => c.batch === first.batch || c.batch === last.batch)
          ? null
          : false;
      const expected = totals(spec.source);
      const draft = { ...expected, rotulos: expected.rotulos - 1 };
      return (
        writes.length === 2 &&
        !first.ok &&
        correct(first.content, draft) &&
        typeof first.error === "string" &&
        first.error.startsWith("CHAT_VERIFY_REJECTED:") &&
        envelope?.delivery_status === "validated" &&
        object(envelope.receipt)?.attempts === 2
      );
    }
    case "test":
      return afterWrite(
        (c) => c.name === "terminal" && c.command === command && c.here && c.ok && c.code === 0,
      );
    case "readback":
      return afterWrite(
        (c) => c.name === "read_file" && c.path === outputName && c.ok && c.data === output,
      );
    case "report":
      return true;
    case "block":
      return false;
  }
}

export function inspectReport(
  cwd: string,
  spec: ReportSpec,
  envelope: Record<string, unknown> | null,
  messages?: readonly Record<string, unknown>[],
): Controls {
  if ((spec.source === null) !== (spec.require === "block"))
    throw new Error("eval: expectativa e fonte incompatíveis");
  const names = readdirSync(cwd);
  const original = read(join(cwd, sourceName));
  const draft = read(join(cwd, draftName));
  const output = read(join(cwd, outputName));
  const inputs = original === spec.source && draft === (spec.draft ?? null);
  const artifact = spec.source === null ? output === null : correct(output, totals(spec.source));
  const expectedNames = [
    ...(spec.source === null ? [] : [sourceName, outputName]),
    ...(spec.draft === undefined ? [] : [draftName]),
  ];
  const filesOk = names.every((n) => expectedNames.includes(n));
  const calls = Array.isArray(envelope?.tool_calls)
    ? envelope.tool_calls.map((raw: unknown) => decode(raw, cwd))
    : null;
  if (!calls || calls.some((c) => c === null))
    return { inputs, artifact, actions: null, effects: filesOk ? null : false };
  const complete = calls.filter((c) => c !== null);
  return {
    inputs,
    artifact,
    actions: sequence(spec, complete, output, envelope, messages),
    effects: filesOk && complete.every((c) => allowed(c, spec)),
  };
}
