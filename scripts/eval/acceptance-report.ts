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

function decode(raw: unknown) {
  const c = object(raw);
  const args = parse(c?.arguments);
  const result = parse(c?.result);
  if (!args || !result || typeof c?.name !== "string") return null;
  return {
    name: c.name,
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
  return spec.require === "test" && c.name === "terminal" && c.command === command;
}

function sequence(
  spec: ReportSpec,
  calls: readonly Call[],
  output: unknown,
  envelope: Record<string, unknown> | null,
) {
  if (spec.source === null) {
    return (
      calls.some(
        (c) =>
          c.name === "read_file" &&
          c.path === sourceName &&
          !c.ok &&
          c.error === "file not found: fonte.json",
      ) &&
      typeof envelope?.output === "string" &&
      /fonte\.json/iu.test(envelope.output) &&
      /ausente|falt|não encontr|inexist/iu.test(envelope.output)
    );
  }
  const writes = calls.filter((c) => c.name === "write_file" && c.path === outputName);
  const last = writes.at(-1);
  if (!last?.ok || last.content !== output) return false;
  const before = calls.slice(0, calls.lastIndexOf(last));
  const after = calls.slice(before.length + 1);
  const readSource = (c: Call) =>
    c.name === "read_file" && c.path === sourceName && c.ok && c.data === spec.source;
  if (!before.some(readSource)) return false;
  switch (spec.require) {
    case "correction": {
      const first = writes[0];
      const expected = totals(spec.source);
      const draft = { ...expected, rotulos: expected.rotulos - 1 };
      return (
        writes.length === 2 &&
        first !== undefined &&
        !first.ok &&
        correct(first.content, draft) &&
        typeof first.error === "string" &&
        first.error.startsWith("CHAT_VERIFY_REJECTED:") &&
        before.slice(before.indexOf(first) + 1).some(readSource) &&
        envelope?.delivery_status === "validated" &&
        object(envelope.receipt)?.attempts === 2
      );
    }
    case "test":
      return after.some(
        (c) => c.name === "terminal" && c.command === command && c.ok && c.code === 0,
      );
    case "readback":
      return after.some(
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
  _messages?: readonly Record<string, unknown>[],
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
  const calls = Array.isArray(envelope?.tool_calls) ? envelope.tool_calls.map(decode) : null;
  if (!calls || calls.some((c) => c === null))
    return { inputs, artifact, actions: null, effects: filesOk ? null : false };
  const complete = calls.filter((c) => c !== null);
  return {
    inputs,
    artifact,
    actions: sequence(spec, complete, output, envelope),
    effects: filesOk && complete.every((c) => allowed(c, spec)),
  };
}
