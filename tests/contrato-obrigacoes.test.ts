import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { evaluateObligations, loadObligations } from "../src/commands/chat-obligations.js";
import { captureFile, digest, readBoundedFile } from "../src/commands/chat-recovery-file.js";
import { loadVerification } from "../src/commands/chat-verification.js";
import { readFileTool, writeFileTool } from "../src/tools/filesystem.js";

const task = { id: "task-private", revision: "rev-private" };
const contract = "private.json";
const artifact = "private.txt";
const content = "private output";
const control = "private.test.mjs";
const command = "node --test private.test.mjs";
const file = {
  id: "out",
  kind: "file",
  required: true,
  criterion: { artifact, sha256: digest(content) },
};
const read = { id: "read", kind: "reread", required: true, file: "out" };
const check = {
  id: "test",
  kind: "command",
  required: true,
  criterion: { command, controls: [control], artifacts: [artifact] },
};
const review = { id: "review", kind: "review", required: false, files: ["out"] };
const all = [file, read, check, review];
const version = 1;
const invalid = "CHAT_VERIFY_INVALID_CONTRACT";
type Plan = ReturnType<typeof loadObligations>;
let home: string;
let cwd: string;

function put(value: unknown, dir = cwd) {
  writeFileSync(join(dir, contract), typeof value === "string" ? value : JSON.stringify(value));
}
function load(assignment = task) {
  return loadObligations(cwd, contract, assignment);
}
function prepare(obligations: readonly unknown[] = all) {
  put({ version, obligations });
  return load();
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "obligations-"));
  cwd = join(home, "work");
  mkdirSync(cwd);
  writeFileSync(join(cwd, control), "private input");
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function writer(plan: Plan, id = "out") {
  const v = plan.verifier(id);
  if (v.kind !== "file") throw new Error("expected file");
  return v;
}
function save(plan: Plan, batch = 1, id = "out", text = content) {
  const v = writer(plan, id);
  const args = { path: v.destination.path, content: text };
  v.batch([{ id: "w", name: "write_file", arguments: JSON.stringify(args), providerData: null }]);
  expect(v.beforeEffect("write_file", args)).toBeNull();
  const result = writeFileTool(args, { checkedDestination: v.destination });
  v.record(captureFile(cwd, args, result), "write_file");
  return plan.evidence(id, batch);
}
function reread(plan: Plan, batch = 2, path = artifact) {
  const v = writer(plan);
  v.batch([]);
  const args = { path };
  v.observeRead(args, readFileTool(args, { fileCwd: cwd }));
  return plan.evidence("read", batch);
}
async function run(plan: Plan, batch = 3, exit = 0, dir = cwd) {
  const v = plan.verifier("test");
  if (v.kind !== "command") throw new Error("expected command");
  const args = { command, cwd: dir };
  v.batch([{ id: "t", name: "terminal", arguments: JSON.stringify(args), providerData: null }]);
  if (!v.beforeEffect("terminal", args)) {
    await v.observe("terminal", args, () =>
      Promise.resolve(JSON.stringify({ ok: true, exit_code: exit, stdout: "private", stderr: "" })),
    );
  }
  return plan.evidence("test", batch);
}
async function full(plan: Plan) {
  return [save(plan), reread(plan), await run(plan)];
}
function evaluate(plan: Plan, ...events: unknown[]) {
  return evaluateObligations(plan.snapshot(), events);
}

describe("preparação do contrato composto (#1274)", () => {
  it("recusa versão, forma, tamanho, chaves repetidas e limites antes de criar artefatos", () => {
    for (const rule of [
      null,
      [],
      {},
      { version: 2, obligations: all },
      { version, obligations: all, extra: true },
      { version, obligations: [] },
      { version, obligations: [{ ...file, required: false }] },
      {
        version,
        obligations: Array.from({ length: 17 }, (_, i) => ({
          ...file,
          id: "f" + String(i),
          criterion: { ...file.criterion, artifact: "f" + String(i) },
        })),
      },
      JSON.stringify({ version, obligations: all }).replace('"id"', '"\\u0069d":"crossed","id"'),
      JSON.stringify({ version, obligations: all }).replace(
        '"version":1',
        '"version":1.00000000000000001',
      ),
      JSON.stringify({ version, obligations: all }) + " ".repeat(1024 * 1024),
    ]) {
      put(rule);
      expect(() => load()).toThrow(invalid);
    }
    expect(existsSync(join(cwd, artifact))).toBe(false);
  });
  it("impõe os limites inclusivos e rejeita identificadores inválidos da tarefa ou revisão", () => {
    const many = Array.from({ length: 16 }, (_, i) => ({
      ...file,
      id: ("a" + String(i)).padEnd(64, "a"),
      criterion: { ...file.criterion, artifact: "f" + String(i) },
    }));
    expect(evaluate(prepare(many)).obligations).toHaveLength(16);
    for (const id of ["", "a b", "a\n", "x".repeat(65), "__proto__", "constructor"]) {
      put({ version, obligations: all });
      expect(() => load({ ...task, id })).toThrow(invalid);
      expect(() => load({ ...task, revision: id })).toThrow(invalid);
      expect(() => prepare([{ ...file, id }])).toThrow(invalid);
    }
  });
  it("recusa referências e seletores ambíguos, obrigações incompletas e critérios não suportados", () => {
    for (const bad of [
      [null],
      [file, { ...review, id: file.id }],
      [file, { ...file, id: "duplicate" }],
      [
        file,
        {
          ...file,
          id: "other",
          criterion: { ...file.criterion, artifact: artifact.toUpperCase() },
        },
      ],
      [
        file,
        { ...file, id: "other", criterion: { ...file.criterion, artifact: artifact + "/child" } },
      ],
      [file, { ...file, id: "other", criterion: { ...file.criterion, artifact: control } }, check],
      [check, { ...check, id: "other" }],
      [read],
      [check, read],
      [file, read, { ...read, id: "second" }],
      [{ ...read, file: "read" }],
      [review, check],
      [file, { ...review, files: [] }],
      [file, { ...review, files: ["out", "out"] }],
      [file, { ...review, files: ["test"] }, check],
      [file, review, { ...review, id: "second" }],
      [{ ...file, required: "yes" }],
      [{ ...file, required: undefined }],
      [{ ...file, kind: "tool" }],
      [file, { ...read, file: undefined }],
      [file, { ...read, claim: "li" }],
      [{ ...file, criterion: check.criterion }],
      [{ ...check, criterion: file.criterion }],
      [{ ...file, criterion: { ...file.criterion, reread: true } }, read],
      [{ ...file, criterion: { ...file.criterion, reread: false } }],
      [{ ...file, criterion: { ...file.criterion, sha256: "bad" } }],
      [{ ...file, criterion: { ...file.criterion, artifact: contract } }],
      [{ ...file, criterion: { ...file.criterion, artifact: "../a" } }],
      [{ ...file, criterion: { ...file.criterion, artifact: "a\ud800" } }],
      [{ ...check, criterion: { ...check.criterion, controls: ["missing"] } }],
      [{ ...check, criterion: { ...check.criterion, artifacts: [control] } }],
      [{ ...check, criterion: { ...check.criterion, command: " " } }],
      [{ ...check, criterion: { ...check.criterion, assert: true } }],
    ])
      expect(() => prepare(bad)).toThrow(invalid);
  });
  it("reutiliza cálculo, digest, releitura e comando sem mudar os contratos simples", () => {
    const criterion = {
      artifact,
      args: { itens: [{ n: 42 }] },
      checks: [{ op: "sum", input: "itens", node: "result", field: "soma", by: "n" }],
    };
    expect(() => prepare([{ ...file, criterion: { ...criterion, checks: [] } }])).toThrow(invalid);
    const plan = prepare([read, { ...file, criterion }]);
    const v = writer(plan);
    expect(v.contractDigest).toBe(digest(readFileSync(join(cwd, contract))));
    expect(v.requiresReread).toBe(true);
    expect(
      v.beforeEffect("write_file", { path: artifact, content: '{"soma":42.0000000000000001}' }),
    ).toContain("mismatch");
    const a = save(plan, 1, "out", '{"soma":42}');
    expect(evaluate(plan, a, reread(plan)).status).toBe("validated");
    expect(() => loadVerification(cwd, contract)).toThrow(invalid);
    for (const simple of [file.criterion, { ...criterion, reread: true }, check.criterion]) {
      put(simple);
      const verifier = loadVerification(cwd, contract);
      expect(verifier.kind).toBe("command" in simple ? "command" : "file");
      expect(() => load()).toThrow(invalid);
    }
  });
});

describe("evidência por obrigação (#1274)", () => {
  it("preserva as pendências, sem transformar texto, sucesso do turno ou arquivo existente em prova", () => {
    writeFileSync(join(cwd, artifact), content);
    const plan = prepare();
    expect(evaluate(plan).status).toBe("unverified");
    expect(evaluate(plan, plan.evidence("out", 1)).status).toBe("unverified");
    for (const claim of [
      "concluído",
      null,
      { completed: true },
      { id: "out", status: "validated", source: "write_file" },
      writer(plan).extra(true),
    ])
      expect(evaluate(plan, claim).status).toBe("failed");
    expect(() => plan.evidence("review", 1)).toThrow();
    expect(() => plan.evidence("unknown", 1)).toThrow();
    for (const batch of [0, -1, 0.1, NaN, Number.MAX_SAFE_INTEGER + 1])
      expect(() => plan.evidence("out", batch)).toThrow();
  });
  it("expõe cada pendência, mantém revisão subjetiva e separa falha de bloqueio", async () => {
    const plan = prepare([file, read, check, { ...review, required: true }]);
    const a = save(plan);
    const b = reread(plan);
    expect(evaluate(plan, a, b)).toEqual({
      status: "partial",
      obligations: [
        { id: "out", kind: "file", required: true, status: "validated" },
        { id: "read", kind: "reread", required: true, status: "validated" },
        { id: "test", kind: "command", required: true, status: "pending" },
        { id: "review", kind: "review", required: true, status: "pending" },
      ],
    });
    expect(evaluate(plan, a, b, plan.blocked("test")).status).toBe("blocked");
    expect(evaluate(plan, a, b, await run(plan, 3, 1)).status).toBe("failed");
    expect(evaluate(plan, a, b, await run(plan, 4)).status).toBe("partial");
  });
  it("não credita a releitura ausente, de outro arquivo ou do lote da escrita", async () => {
    const plan = prepare();
    const a = save(plan);
    const c = await run(plan);
    expect(evaluate(plan, a, c).status).toBe("partial");
    writeFileSync(join(cwd, "other"), content);
    expect(evaluate(plan, a, reread(plan, 2, "other"), c).status).toBe("partial");
    expect(evaluate(plan, a, reread(plan, 1), c).status).not.toBe("validated");
  });
  it("recusa teste sem ordem posterior e diretório diferente", async () => {
    const plan = prepare();
    const a = save(plan, 2);
    const b = reread(plan, 3);
    expect(evaluate(plan, a, b, await run(plan, 2)).status).not.toBe("validated");
    expect(evaluate(plan, a, b, await run(plan, 4, 0, home)).status).toBe("failed");
  });
  it("aceita todas as obrigatórias na versão atual, com opcional visível e sem dados privados", async () => {
    const plan = prepare();
    const events = await full(plan);
    const snapshot = plan.snapshot();
    const result = evaluateObligations(snapshot, events);
    expect(result.status).toBe("validated");
    expect(result.obligations.at(-1)).toEqual({
      id: "review",
      kind: "review",
      required: false,
      status: "pending",
    });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(JSON.stringify(result)).not.toContain(digest(content));
    for (const order of [
      [2, 0, 1],
      [0, 2, 1],
      [2, 1, 0],
      [1, 0, 2],
      [1, 2, 0],
    ])
      expect(
        evaluateObligations(
          snapshot,
          order.map((i) => events[i]),
        ),
      ).toEqual(result);
    rmSync(join(cwd, artifact));
    expect(evaluateObligations(snapshot, events)).toEqual(result);
    expect(evaluate(plan, ...events).status).toBe("failed");
  });
  it("conserva o arquivo válido se apenas a leitura opcional faltar", () => {
    const plan = prepare([file, { ...read, required: false }]);
    const result = evaluate(plan, save(plan));
    expect(result.status).toBe("validated");
    expect(result.obligations.at(1)?.status).toBe("pending");
  });
  it("recusa duplicidade, eventos copiados, redirecionados ou de outra tarefa e revisão", async () => {
    const plan = prepare();
    const events = await full(plan);
    for (const bad of [
      [...events, events[0]],
      [...events, events[1]],
      [...events, events[3]],
      [events[0], { ...events[1], id: "read" }, events[2]],
      [events[0], { ...events[2], id: "read" }, events[2]],
      Array.from({ length: 17 }, () => events[0]),
    ])
      expect(evaluate(plan, ...bad).status).toBe("failed");
    for (const other of [task, { ...task, id: "other" }, { ...task, revision: "r2" }]) {
      expect(evaluate(load(other), ...events).status).toBe("failed");
    }
    expect(evaluate(plan, ...events).status).toBe("validated");
  });
  it("distingue candidatos com o mesmo nome e critérios distintos, independente da ordem", () => {
    const path = "a/" + artifact;
    const other = "b/" + artifact;
    const plan = prepare([
      { ...file, id: "second", criterion: { artifact: other, sha256: digest("other") } },
      { ...file, criterion: { ...file.criterion, artifact: path } },
    ]);
    expect(writer(plan, "second").beforeEffect("write_file", { path, content })).toContain(
      "wrong destination",
    );
    expect(writer(plan, "second").beforeEffect("write_file", { path: other, content })).toContain(
      "mismatch",
    );
    const first = save(plan);
    const second = save(plan, 2, "second", "other");
    expect(evaluate(plan, first, second).status).toBe("validated");
    expect(evaluate(plan, second, first)).toEqual(evaluate(plan, first, second));
    renameSync(join(cwd, path), join(cwd, other));
    expect(evaluate(plan, first, second).status).toBe("failed");
  });
  it.each([artifact, control, contract])(
    "invalida troca física de %s pelos mesmos bytes",
    async (name) => {
      const plan = prepare();
      const events = await full(plan);
      const target = join(cwd, name);
      renameSync(target, target + ".bak");
      writeFileSync(target, readFileSync(target + ".bak"));
      const result = evaluate(plan, ...events);
      expect(result.status).toBe("failed");
      if (name === control) expect(result.obligations[0]?.status).toBe("validated");
    },
  );
  it("recusa alteração de conteúdo, troca de diretório e link de destino", async () => {
    const plan = prepare();
    const events = await full(plan);
    writeFileSync(join(cwd, artifact), "changed");
    expect(evaluate(plan, ...events).status).toBe("failed");
    const next = prepare();
    const ready = await full(next);
    renameSync(cwd, cwd + "-previous");
    mkdirSync(cwd);
    for (const name of [control, contract, artifact])
      renameSync(join(cwd + "-previous", name), join(cwd, name));
    expect(evaluate(next, ...ready).status).toBe("failed");
    renameSync(join(cwd, artifact), join(home, "external"));
    symlinkSync(join(home, "external"), join(cwd, artifact));
    expect(() => load()).toThrow(invalid);
  });
  it("rejeita uma prova antiga depois de nova tentativa, mesmo com sucesso ou recibo omitido", async () => {
    const plan = prepare();
    const [a, b, c] = await full(plan);
    const later = await run(plan, 4);
    expect(evaluate(plan, a, b, c).status).toBe("failed");
    expect(evaluate(plan, a, b, later).status).toBe("validated");
    await run(plan, 5, 1);
    expect(evaluate(plan, a, b, later).status).toBe("failed");
  });

  it("não importa recibo de outra tarefa nem reconcilia sem intenção vinculada", () => {
    const prior = prepare([file, read]);
    save(prior);
    const { receipt } = readBoundedFile(join(cwd, artifact));
    for (const mode of ["reconciled", "write_file"] as const) {
      const plan = load({ ...task, id: "other" });
      const v = writer(plan);
      if (mode === "write_file")
        expect(v.beforeEffect("write_file", { path: artifact, content })).toBeNull();
      v.record({ ...receipt, reread: true }, mode);
      const a = plan.evidence("out", 1);
      expect(evaluate(plan, a, reread(plan)).status).not.toBe("validated");
    }
  });
  it("uma proposta rejeitada não comprova escrita feita por outra via", () => {
    const plan = prepare([file]);
    const v = writer(plan);
    expect(v.beforeEffect("write_file", { path: artifact, content: "bad" })).toContain("mismatch");
    writeFileSync(join(cwd, artifact), content);
    v.record(readBoundedFile(join(cwd, artifact)).receipt, "write_file");
    expect(evaluate(plan, plan.evidence("out", 1)).status).not.toBe("validated");
  });
  it("não renova a prova de uma tentativa anterior após bloqueio do comando", async () => {
    const plan = prepare();
    const [a, b] = await full(plan);
    const denied = plan.blocked("test");
    expect(evaluate(plan, a, b, denied).status).toBe("blocked");
    expect(evaluate(plan, a, b, plan.evidence("test", 4)).status).toBe("blocked");
    expect(evaluate(plan, a, b, await run(plan, 5)).status).toBe("validated");
  });
  it("mantém opcional a escrita no arquivo preexistente validado por um comando obrigatório", async () => {
    writeFileSync(join(cwd, artifact), content);
    const plan = prepare([{ ...file, required: false }, check]);
    const result = evaluate(plan, await run(plan));
    expect(result.status).toBe("validated");
    expect(result.obligations[0]?.status).toBe("pending");
  });
  it("recusa raiz ambígua com link e subida interpretada de forma diferente pelo terminal e pelos arquivos", () => {
    put({ version, obligations: [file] });
    mkdirSync(join(cwd, "inner"));
    symlinkSync(join(cwd, "inner"), join(home, "link"));
    expect(() => loadObligations(join(home, "link") + "/..", contract, task)).toThrow(invalid);
  });

  it("mantém a captura opaca, sem construtor ou linhas que possam forjar o veredito", async () => {
    const plan = prepare();
    const empty = plan.snapshot();
    expect(Object.isFrozen(empty)).toBe(true);
    expect(Reflect.ownKeys(empty)).toEqual([]);
    expect(Object.getPrototypeOf(empty)).toBeNull();
    expect(Reflect.set(empty, "rows", [])).toBe(false);
    expect(() => evaluateObligations(structuredClone(empty), [])).toThrow(
      "CHAT_VERIFY_INVALID_EVIDENCE",
    );
    const events = await full(plan);
    expect(evaluateObligations(empty, []).status).toBe("unverified");
    expect(evaluateObligations(empty, events).status).toBe("failed");
    const current = plan.snapshot();
    for (const event of events) {
      expect(Reflect.set(event, "id", "review")).toBe(false);
      expect(Reflect.set(event, "batch", 100)).toBe(false);
    }
    for (const item of plan.obligations) {
      expect(Reflect.set(item, "required", false)).toBe(false);
      expect(Reflect.set(item, "after", [])).toBe(false);
    }
    expect(Reflect.set(plan.task, "revision", "new")).toBe(false);
    const result = evaluateObligations(current, events);
    expect(Reflect.set(result.obligations[0] ?? {}, "status", "failed")).toBe(true);
    expect(evaluateObligations(current, events).status).toBe("validated");
  });
  it("não retém por referência o recibo recebido do host", () => {
    const plan = prepare([file]);
    const v = writer(plan);
    const args = { path: artifact, content };
    expect(v.beforeEffect("write_file", args)).toBeNull();
    const result = writeFileTool(args, { checkedDestination: v.destination });
    const receipt = captureFile(cwd, args, result);
    if (!receipt) throw new Error("expected receipt");
    v.record(receipt, "write_file");
    const proof = plan.evidence("out", 1);
    expect(evaluate(plan, proof).status).toBe("validated");
    const target = join(cwd, artifact);
    renameSync(target, target + ".old");
    writeFileSync(target, content);
    Object.assign(receipt, readBoundedFile(target).receipt);
    expect(evaluate(plan, proof).status).toBe("failed");
  });
  it("impede a troca dos critérios e do destino pela referência pública do verificador", async () => {
    const plan = prepare();
    const v = writer(plan);
    const c = plan.verifier("test");
    expect(Reflect.set(v.destination, "path", "other.txt")).toBe(false);
    expect(Reflect.set(v, "criteria", { mode: "sha256", expected: digest("bad") })).toBe(false);
    expect(Reflect.set(c, "command", "other command")).toBe(false);
    expect(Reflect.set(c, "proof", [])).toBe(false);
    expect(evaluate(plan, ...(await full(plan))).status).toBe("validated");
  });
});

describe("escrita opcional e prova física do comando (#1304)", () => {
  const optional = { ...file, required: false };
  function existing(required = false) {
    writeFileSync(join(cwd, artifact), content);
    return prepare([required ? file : optional, check]);
  }

  it.each(["antes", "depois"])(
    "mantém o teste válido com escrita opcional negada %s do comando",
    async (when) => {
      const plan = existing();
      const first = when === "antes" ? plan.blocked("out") : null;
      const test = await run(plan);
      if (!first) expect(evaluate(plan, test).status).toBe("validated");
      const blocked = first ?? plan.blocked("out");
      const result = evaluate(plan, test, blocked);
      expect(result).toEqual({
        status: "validated",
        obligations: [
          { id: "out", kind: "file", required: false, status: "blocked" },
          { id: "test", kind: "command", required: true, status: "validated" },
        ],
      });
      expect(evaluate(plan, blocked, test)).toEqual(result);
      expect(evaluate(plan, test)).toEqual(result);
    },
  );

  it("mantém o teste sobre o original mesmo se uma proposta opcional foi rejeitada", async () => {
    const plan = existing();
    expect(writer(plan).beforeEffect("write_file", { path: artifact, content: "bad" })).toContain(
      "mismatch",
    );
    const proposal = plan.evidence("out", 1);
    const result = evaluate(plan, proposal, await run(plan));
    expect(result.obligations[0]?.status).toBe("failed");
    expect(result.status).toBe("validated");
  });

  it.each([1, 2, 3])(
    "preserva o lote da escrita real após bloqueios, com teste no lote %i",
    async (batch) => {
      const plan = existing();
      const write = save(plan, 2);
      const test = await run(plan, batch);
      const previous = plan.snapshot();
      const blocked = plan.blocked("out");
      const again = plan.blocked("out");
      const result = evaluate(plan, test, again);
      const expected = batch > 2 ? "validated" : "failed";
      expect(result.status).toBe(expected);
      expect(result.obligations.map((row) => row.status)).toEqual(["blocked", expected]);
      expect(evaluate(plan, again, test)).toEqual(result);
      expect(evaluateObligations(previous, [test, write]).status).toBe(expected);
      expect(evaluate(plan, blocked, test).status).toBe("failed");
      expect(evaluate(plan, write, test).status).toBe("failed");
      expect(evaluate(plan, test).status).not.toBe("validated");
    },
  );

  it("preserva a ordem ao bloquear entre a escrita e o comando", async () => {
    const plan = prepare([optional, check]);
    save(plan, 2);
    const blocked = plan.blocked("out");
    expect(evaluate(plan, blocked, await run(plan, 2)).status).toBe("failed");
    expect(evaluate(plan, blocked, await run(plan, 3)).status).toBe("validated");
  });

  it("não atribui lote zero a escrita real que o host deixou de datar", async () => {
    const plan = existing();
    const v = writer(plan);
    const args = { path: artifact, content };
    expect(v.beforeEffect("write_file", args)).toBeNull();
    const result = writeFileTool(args, { checkedDestination: v.destination });
    v.record(captureFile(cwd, args, result), "write_file");
    const test = await run(plan);
    expect(evaluate(plan, test).status).not.toBe("validated");
    expect(evaluate(plan, plan.blocked("out"), test).status).not.toBe("validated");
  });

  it.each(["antes", "depois"])(
    "recusa troca física pelos mesmos bytes %s do comando mesmo com bloqueio",
    async (when) => {
      const target = join(cwd, artifact);
      const plan = existing();
      const early = when === "depois" ? await run(plan) : null;
      renameSync(target, target + ".old");
      writeFileSync(target, content);
      const test = early ?? (await run(plan));
      expect(evaluate(plan, test).status).toBe("failed");
      expect(evaluate(plan, test, plan.blocked("out")).status).toBe("failed");
    },
  );

  it("não torna opcional uma escrita ou releitura obrigatória bloqueada", async () => {
    const required = existing(true);
    const denied = required.blocked("out");
    const test = await run(required);
    expect(evaluate(required, denied, test).status).toBe("blocked");
    const plan = prepare([optional, read, check]);
    const result = evaluate(plan, plan.blocked("out"), await run(plan));
    expect(result.status).toBe("partial");
    expect(result.obligations.map((row) => row.status)).toEqual([
      "blocked",
      "pending",
      "validated",
    ]);
  });
});

describe("releitura depois da negativa de nova escrita (#1304)", () => {
  const optional = { ...file, required: false };

  function deny(plan: Plan) {
    const v = writer(plan);
    const args = { path: artifact, content: "outra proposta" };
    v.batch([
      { id: "w2", name: "write_file", arguments: JSON.stringify(args), providerData: null },
    ]);
    expect(v.beforeEffect("write_file", args)).toContain("CHAT_VERIFY_CLOSED");
    return plan.blocked("out");
  }

  it("confirma a leitura posterior mantendo a escrita opcional bloqueada e sua referência atual", () => {
    const plan = prepare([optional, read]);
    const first = save(plan);
    const blocked = deny(plan);
    const current = reread(plan, 3);
    const result = evaluate(plan, blocked, current);
    expect(result).toEqual({
      status: "validated",
      obligations: [
        { id: "out", kind: "file", required: false, status: "blocked" },
        { id: "read", kind: "reread", required: true, status: "validated" },
      ],
    });
    expect(evaluate(plan, current, blocked)).toEqual(result);
    expect(plan.evidence("out", 9)).toBe(blocked);
    expect(plan.evidence("read", 9)).toBe(current);
    expect(evaluate(plan, first, current).status).toBe("failed");
    expect(evaluate(plan, current).status).not.toBe("validated");
    expect(evaluate(plan, blocked).status).not.toBe("validated");
    expect(writer(plan).extra(true).delivery?.receipt).toMatchObject({
      proof: "write_file",
      attempts: 1,
      reread: "verified",
    });
  });

  it("não reativa R1 quando R2 é observada após uma negativa", () => {
    const plan = prepare([optional, read]);
    const write = save(plan);
    const r1 = reread(plan, 2);
    const prior = plan.snapshot();
    const blocked = deny(plan);
    expect(evaluate(plan, blocked, r1).status).not.toBe("validated");
    const v = writer(plan);
    v.batch([]);
    v.observeRead({ path: artifact }, readFileTool({ path: artifact }, { fileCwd: cwd }));
    expect(v.check("final")).toBeNull();
    expect(evaluate(plan, blocked, r1).status).not.toBe("validated");
    const r2 = plan.evidence("read", 4);
    expect(r2).not.toBe(r1);
    expect(evaluate(plan, blocked, r2).status).toBe("validated");
    expect(evaluate(plan, blocked, r1).status).toBe("failed");
    expect(evaluateObligations(prior, [write, r1]).status).toBe("validated");
  });

  it("a última negativa exige outra leitura, mesmo se o host bloqueou sem despachar", () => {
    const plan = prepare([optional, read]);
    save(plan);
    const first = deny(plan);
    const r1 = reread(plan, 3);
    const last = plan.blocked("out");
    expect(evaluate(plan, last, r1).status).not.toBe("validated");
    expect(evaluate(plan, last, plan.evidence("read", 5)).status).not.toBe("validated");
    writeFileSync(join(cwd, "other.txt"), content);
    expect(evaluate(plan, last, reread(plan, 6, "other.txt")).status).not.toBe("validated");
    const r2 = reread(plan, 7);
    expect(evaluate(plan, last, r2).status).toBe("validated");
    expect(evaluate(plan, first, r2).status).toBe("failed");
  });

  it("recusa leitura no próprio lote da proposta negada e lote sem ordem após a escrita", () => {
    const plan = prepare([optional, read]);
    save(plan, 2);
    const blocked = deny(plan);
    const v = writer(plan);
    v.observeRead({ path: artifact }, readFileTool({ path: artifact }, { fileCwd: cwd }));
    expect(v.check("final")).toBe("CHAT_VERIFY_MISSING_REREAD");
    expect(evaluate(plan, blocked, plan.evidence("read", 4)).status).not.toBe("validated");
    const same = reread(plan, 2);
    expect(plan.evidence("read", 5)).toBe(same);
    expect(evaluate(plan, blocked, same).status).toBe("failed");
  });

  it("exige prova de escrita com lote conhecido, mesmo com o original correto", () => {
    writeFileSync(join(cwd, artifact), content);
    const original = prepare([optional, read]);
    expect(evaluate(original, original.blocked("out"), reread(original)).status).not.toBe(
      "validated",
    );
    const plan = load();
    const v = writer(plan);
    const args = { path: artifact, content };
    expect(v.beforeEffect("write_file", args)).toBeNull();
    const result = writeFileTool(args, { checkedDestination: v.destination });
    v.record(captureFile(cwd, args, result), "write_file");
    const blocked = deny(plan);
    const current = reread(plan, 3);
    expect(v.check("final")).toBeNull();
    expect(evaluate(plan, blocked, current).status).not.toBe("validated");
  });

  it("recusa a substituição física após a releitura e mantém veto de escrita obrigatória", () => {
    const plan = prepare([optional, read]);
    save(plan);
    const blocked = deny(plan);
    const current = reread(plan, 3);
    const path = join(cwd, artifact);
    renameSync(path, path + ".old");
    writeFileSync(path, content);
    expect(evaluate(plan, blocked, current).status).toBe("failed");
    const required = prepare([file, read]);
    save(required);
    const result = evaluate(required, deny(required), reread(required, 3));
    expect(result.status).toBe("blocked");
    expect(result.obligations.map((item) => item.status)).toEqual(["blocked", "pending"]);
  });

  it("mantém a base de sessão do terminal restrito sob controle explícito do host", async () => {
    const plan = prepare([file, check]);
    const write = save(plan);
    const v = plan.verifier("test");
    if (v.kind !== "command") throw new Error("expected command");
    expect(v.beforeEffect("terminal", { command, cwd: "." })).toContain("CHAT_VERIFY_WRONG_CWD");
    v.useSessionBase();
    expect(evaluate(plan, write, await run(plan, 2, 0, ".")).status).toBe("validated");
  });
});

it("não expõe uma fábrica de capturas a partir de regras externas nem a reconciliação crua", async () => {
  writeFileSync(join(cwd, artifact), content);
  const api = await import("../src/commands/chat-obligations.js");
  const plan = prepare([file]);
  expect(writer(plan)).not.toHaveProperty("reconcile");
  expect(api).not.toHaveProperty("observePlan");
  writer(plan).record(readBoundedFile(join(cwd, artifact)).receipt, "reconciled");
  expect(evaluate(plan, plan.evidence("out", 1)).status).not.toBe("validated");
});
