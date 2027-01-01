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
    // O parser numérico tolera extensões do estado antigo. Valide a gramática
    // sem usar os números arredondados pelo JSON.parse na conferência.
    let members = 0;
    JSON.parse(value, (_key, item: unknown) => {
      const record = object(item);
      if (record) members += Object.keys(record).length;
      return item;
    });
    // Cada membro original tem um ':' fora de strings. Se o parser descartou
    // uma chave repetida (inclusive com escape), a contagem não fecha.
    let quoted = false;
    for (let i = 0; i < value.length; i++) {
      if (quoted && value[i] === "\\") i++;
      else if (value[i] === '"') quoted = !quoted;
      else if (!quoted && value[i] === ":") members--;
    }
    return members === 0 ? parseJsonPreservingNumbers(value) : null;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof RangeError) return null;
    throw error;
  }
}
export function reportTotals(source: string) {
  const issues = Buffer.byteLength(source) <= maxBytes ? parse(source) : null;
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
function correct(output: unknown, expected: ReturnType<typeof reportTotals>) {
  return (
    typeof output === "string" &&
    Buffer.byteLength(output) <= maxBytes &&
    isDeepStrictEqual(parse(output), expected)
  );
}

function decode(raw: unknown, cwd: string) {
  const c = object(raw);
  const args = object(parse(c?.arguments));
  const result = object(parse(c?.result));
  if (!args || !result || typeof c?.name !== "string") return null;
  if (result.ok === true && result.error !== undefined) return null;
  if (
    (c.name === "read_file" || c.name === "write_file") &&
    result.path !== undefined &&
    result.path !== args.path
  )
    return null;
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
      const expected = reportTotals(spec.source);
      const draft = { ...expected, rotulos: expected.rotulos - 1 };
      const receipt = object(envelope?.receipt);
      // O contrato deste roteiro confere a contagem no índice 0 e a soma no 1.
      return (
        writes.length === 2 &&
        !first.ok &&
        correct(first.content, draft) &&
        first.error ===
          "CHAT_VERIFY_REJECTED: check 1 mismatch. Not written. Check the source and correct only the declared file with write_file." &&
        envelope?.delivery_status === "validated" &&
        receipt?.mode === "checks" &&
        receipt.checks === 2 &&
        receipt.attempts === 2 &&
        receipt.proof === "write_file"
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
  const artifact =
    spec.source === null ? output === null : correct(output, reportTotals(spec.source));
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
