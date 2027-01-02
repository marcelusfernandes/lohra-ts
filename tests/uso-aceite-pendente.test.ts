import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { text } from "node:stream/consumers";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";

const artifact = "entrega.txt";
const control = "referencia.txt";
const command = "printf x >> execucoes && cmp -s entrega.txt referencia.txt";
const terminalContract = { command, artifacts: [artifact], controls: [control] };
const fileContract = { artifact, sha256: createHash("sha256").update("ok").digest("hex") };
const contract = "contrato.json";
const request = "Entregue o arquivo. Pedido reservado T-1296.";
const usage = {
  prompt_tokens: 16,
  prompt_tokens_details: { cached_tokens: 4 },
  completion_tokens: 5,
  completion_tokens_details: { reasoning_tokens: 1 },
};

function tool(name: string, args: object) {
  return {
    id: "id-" + name,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
}
const write = tool("write_file", { path: artifact, content: "ok" });
const wrong = tool("write_file", { path: artifact, content: "erro" });
const read = tool("read_file", { path: artifact });
const test = tool("terminal", { command });
const elsewhere = tool("terminal", { command, cwd: ".." });

type Step = ReturnType<typeof tool> | "stop" | "length" | "tool_calls" | "sem uso";
function reply(step: Step, omitUsage = false) {
  const call = typeof step !== "string";
  const message = call ? { content: null, tool_calls: [step] } : { content: "Terminei." };
  const finish = call ? "tool_calls" : step === "sem uso" ? "stop" : step;
  return JSON.stringify({
    choices: [{ finish_reason: finish, message: { role: "assistant", ...message } }],
    ...(omitUsage || step === "sem uso" ? {} : { usage }),
  });
}

let root: string;
let home: string;
let cwd: string;
const path = (name: string) => join(cwd, name);
const configure = (rule: object = fileContract) => {
  fs.writeFileSync(path(contract), JSON.stringify(rule));
};
beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "lohra-uso-")));
  cwd = join(root, "projeto");
  home = join(root, "perfil");
  fs.mkdirSync(cwd);
  fs.mkdirSync(home);
  configure(terminalContract);
  fs.writeFileSync(path(control), "ok");
  const probe = {
    input_usd: 1000000,
    output_usd: 2000000,
    cached_input_usd: 500000,
    reasoning_usd: 1000000,
  };
  fs.writeFileSync(join(home, "pricing.json"), JSON.stringify({ openrouter: { probe } }));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function state<T>(fn: (db: Database.Database) => T): T {
  const db = new Database(join(home, "state.db"), { fileMustExist: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function snapshot() {
  return state((db) => ({
    counts: db.prepare("SELECT * FROM sessions").get(),
    history: db.prepare("SELECT role, content FROM messages ORDER BY id").all(),
    pending: db.prepare("SELECT * FROM chat_effects").get() as
      { pending: string; intent_json: string; receipt: string } | undefined,
    notices: db.prepare("SELECT message FROM operator_notices").all(),
  }));
}

// Mude o disco entre a checagem do laço e a guarda HTTP. A sonda só
// sincroniza o processo da CLI, sem simular o envio ou a decisão da guarda.
function afterCheck(change: "troca" | "remoção" | "cancelamento", earlier: number) {
  const module = new URL("../src/commands/chat-recovery.ts", import.meta.url);
  const hook = join(root, "guarda.mjs");
  fs.writeFileSync(
    hook,
    `
    import * as fs from 'node:fs';
    import { ChatRecovery } from ${JSON.stringify(module.href)};
    const start = ChatRecovery.prototype.requestStarted;
    let previous = ${String(earlier)};
    ChatRecovery.prototype.requestStarted = function (...args) {
      start.apply(this, args);
      if (previous-- !== 0) return;
      if ("${change}" === "cancelamento") process.emit("SIGINT");
      if ("${change}" !== "troca") fs.rmSync("${contract}");
      else fs.writeFileSync("${contract}", JSON.stringify({artifact:"${artifact}", sha256:"0".repeat(64)}));
    };`,
  );
  return ["--import", hook];
}

interface Options {
  guard?: "troca" | "remoção" | "cancelamento";
  input?: string;
  session?: string;
  ack?: string;
  limit?: number;
  beforeLast?: () => void;
  status?: 400 | 503;
  missingUsage?: number;
  unverified?: boolean;
  compact?: "principal" | "auxiliar";
  auxCalls?: number;
}

// Um processo por tentativa. O servidor mede os POSTs e permite exercer
// mudanças no disco entre o último efeito e a resposta final do modelo.
async function cli(steps: readonly Step[], options: Options = {}) {
  const posts: string[] = [];
  const server = createServer((req, res) => {
    if (req.method !== "POST") {
      req.resume();
      res.end("{}");
      return;
    }
    let body = "";
    req.setEncoding("utf8").on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      posts.push(body);
      if (posts.length === steps.length) options.beforeLast?.();
      if (posts.length === steps.length && options.status) {
        res.writeHead(options.status, {
          "content-type": "application/json",
          "retry-after-ms": "1",
        });
        res.end('{"error":{"message":"CHAT_VERIFY_RECOVERY_MISMATCH","submitted":false}}');
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(reply(steps[posts.length - 1] ?? "stop", options.missingUsage === posts.length));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("porta ausente");
    const proc = spawn(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        ...(options.guard ? afterCheck(options.guard, steps.length) : []),
        fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
        "chat",
        "--json",
        "--no-input",
        "--provider",
        options.compact === "auxiliar" ? "deepseek" : "openrouter",
        "--model",
        "probe",
        ...(options.session ? ["--session", options.session] : []),
        ...(options.limit ? ["--max-iterations", String(options.limit)] : []),
        ...(options.ack
          ? ["--ack-effects", options.ack]
          : options.unverified
            ? []
            : ["--verify", contract]),
        options.input ?? (options.session ? "continue" : request),
      ],
      {
        cwd,
        timeout: 20000,
        env: {
          HOME: root,
          PATH: process.env.PATH ?? "",
          SHELL: "/bin/sh",
          TMPDIR: root,
          CODEX_HOME: join(root, ".codex"),
          LOHRA_HOME: home,
          LOHRA_NO_WIZARD: "1",
          LOHRA_PROVIDER_BASE_URL: "http://127.0.0.1:" + String(address.port) + "/v1",
          OPENROUTER_API_KEY: "fixture",
          DEEPSEEK_API_KEY: "fixture",
          ...(options.compact ? { LOHRA_CONTEXT_WINDOW: "19000" } : {}),
        },
      },
    );
    const [closed, stdout, stderr] = await Promise.all([
      once(proc, "close"),
      text(proc.stdout),
      text(proc.stderr),
    ]);
    const code = closed[0] as number | null;
    expect(posts, stderr).toHaveLength(steps.length);
    const json = JSON.parse(stdout) as { session_id: string; recovery?: { id: string } };
    expect(json).toMatchObject({ api_calls: steps.length - (options.auxCalls ?? 0) });
    return { ...json, code, posts, stderr };
  } finally {
    server.closeAllConnections();
    await once(server.close(), "close");
  }
}

function tokens(n: number) {
  return {
    input_tokens: n * 12,
    output_tokens: n * 5,
    cache_read_tokens: n * 4,
    reasoning_tokens: n,
  };
}
function totals(n: number, priced = n) {
  return { ...tokens(n), cache_write_tokens: 0, api_call_count: n, priced_call_count: priced };
}
function cost(n: number) {
  return { usd: 25 * n, gross_usd: 27 * n };
}
function recorded(turn: Awaited<ReturnType<typeof cli>>, n: number, total = n) {
  expect(snapshot().counts).toMatchObject({
    ...totals(total),
    actual_cost_usd: cost(total).usd,
    estimated_cost_usd: cost(total).gross_usd,
  });
  expect(turn).toMatchObject({
    usage_total: tokens(n),
    cost: cost(n),
    session: { ...totals(total), cost: cost(total) },
  });
}
const changeHolder = "UPDATE chat_effects SET holder='outro'";
const suppress = (event: string) =>
  "CREATE TRIGGER falha BEFORE " + event + " BEGIN SELECT RAISE(IGNORE); END";
const ignoreUsage = suppress("UPDATE OF input_tokens ON sessions");
const takeOver =
  "CREATE TRIGGER troca AFTER UPDATE OF input_tokens ON sessions BEGIN UPDATE chat_effects SET holder='outro'; END";
const sql = (query: string) => () => state((db) => db.exec(query));
const abortUsage =
  "CREATE TRIGGER falha BEFORE UPDATE OF input_tokens ON sessions BEGIN SELECT RAISE(ABORT,'privado'); END";
const denied = { code: 1, completed: false, delivery_status: "failed" };
const accepted = { code: 0, completed: true, delivery_status: "validated", error: null };
function simpleTest() {
  const script = "verificar-uso.cjs";
  const source = `const fs = require("node:fs");
fs.appendFileSync("execucoes", "x");
if (!fs.readFileSync("entrega.txt").equals(fs.readFileSync("referencia.txt"))) { console.log('{"lohra_test":"functional_failure","version":1}'); process.exitCode = 1; }`;
  fs.writeFileSync(path(script), source);
  const command = "node " + script;
  const controls = [control, script];
  configure({ ...terminalContract, command, controls, functional_failure: true });
  return tool("terminal", { command });
}
it.each([
  ["falta do teste", [write, "stop"], "CHAT_VERIFY_MISSING_COMMAND", 0],
  ["pasta errada", [write, elsewhere, "stop"], "CHAT_VERIFY_WRONG_CWD", 0],
  ["saída não zero", [wrong, test, "stop"], "CHAT_VERIFY_COMMAND_FAILED", 1],
  [
    "teste antes da última escrita",
    [write, test, wrong, "stop"],
    "CHAT_VERIFY_ARTIFACT_CHANGED",
    1,
  ],
  ["troca física", [write, test, "stop"], "CHAT_VERIFY_ARTIFACT_CHANGED", 1],
  ["teste válido", [write, test, "stop"], null, 1],
] as const)(
  "comando com %s soma só o uso desta execução",
  async (mode, steps, error, count) => {
    const turn = await cli(mode === "saída não zero" ? [wrong, simpleTest(), "stop"] : steps, {
      beforeLast() {
        if (mode === "troca física") {
          fs.renameSync(path(artifact), path("original"));
          fs.writeFileSync(path(artifact), "ok");
        }
      },
    });
    expect(turn, turn.stderr).toMatchObject(error ? { ...denied, error } : accepted);
    const trace = path("execucoes");
    expect(fs.existsSync(trace) ? fs.readFileSync(trace, "utf8") : "").toBe("x".repeat(count));
    if (error) {
      expect(snapshot().history).toEqual([]);
      expect(turn.recovery).toEqual({ status: "pending", id: snapshot().pending?.pending });
    } else {
      expect(snapshot().pending).toBeUndefined();
    }
    recorded(turn, steps.length);
  },
  30000,
);

// Após uma recusa sem pedido confirmado (#1366), só um pedido completo
// permite prosseguir. A recusa da mensagem curta não gera novos envios.
async function resend(session: string, steps: readonly Step[]) {
  const counts = snapshot().counts;
  expect(await cli([], { session })).toMatchObject({
    ...denied,
    error: "CHAT_VERIFY_RESEND_REQUEST",
  });
  expect(snapshot().counts).toEqual(counts);
  return cli(steps, { session, input: "Entregue entrega.txt com o conteúdo ok." });
}

it("exige resolução manual do terminal e soma o uso das duas tentativas", async () => {
  const verify = simpleTest();
  const first = await cli([wrong, verify, "stop"]);
  const session = first.session_id;
  const ack = first.recovery?.id;
  if (!ack) throw new Error("faltou a pendência do terminal");
  recorded(first, 3);
  expect(await cli([], { session })).toMatchObject({ ...denied, error: "CHAT_EFFECT_UNCERTAIN" });
  expect(await cli([], { session, ack })).toMatchObject({ code: 0, completed: false });
  expect(snapshot().history).toEqual([]);
  const retry = await resend(session, [write, verify, "stop"]);
  expect(retry).toMatchObject(accepted);
  expect(fs.readFileSync(path("execucoes"), "utf8")).toBe("xx");
  recorded(retry, 3, 6);
}, 60000);

it("retém só o pedido elegível, recusa três propostas e acumula a correção", async () => {
  configure(fileContract);
  const first = await cli(["stop"]);
  expect(first).toMatchObject({ ...denied, error: "CHAT_VERIFY_MISSING_WRITE" });
  const session = first.session_id;
  recorded(first, 1);
  const wrongs = ["a", "b", "c"].map((content) => tool("write_file", { path: artifact, content }));
  const refused = await cli(wrongs, { session });
  expect(refused).toMatchObject({ ...denied, error: "CHAT_VERIFY_REJECTED: SHA-256 mismatch" });
  expect(fs.existsSync(path(artifact))).toBe(false);
  expect(snapshot().history).toEqual([{ role: "user", content: request }]);
  recorded(refused, 3, 4);
  const done = await resend(session, [write, "stop"]);
  expect(done).toMatchObject(accepted);
  expect(done.posts[0]?.split(request)).toHaveLength(2);
  recorded(done, 2, 6);
}, 50000);

it.each([false, true])(
  "veto na retomada conserva intenção e arquivo (sem contrato %s)",
  async (unverified) => {
    configure(fileContract);
    const first = await cli([write], { limit: 1, unverified });
    expect(first).toMatchObject({ ...denied, stop_reason: "tool_calls" });
    recorded(first, 1);
    const session = first.session_id;
    const file = fs.statSync(path(artifact), { bigint: true });
    const before = snapshot().pending;
    expect(before?.intent_json).toContain(request);
    const veto = await cli([read, wrong], { session, unverified });
    expect(veto).toMatchObject({
      ...denied,
      error: "CHAT_EFFECT_READ_ONLY",
      tool_calls: [{ name: "read_file" }],
      recovery: first.recovery,
    });
    expect(veto.posts.every((body) => body.split(request).length === 2)).toBe(true);
    expect(snapshot().pending).toEqual(before);
    expect(snapshot().history).toEqual([]);
    expect(JSON.stringify(snapshot().notices)).not.toContain(request);
    recorded(veto, 2, 3);
    const done = await cli([read, "stop"], { session, unverified });
    expect(done).toMatchObject({ code: 0, recovery: { status: "reconciled" } });
    const after = fs.statSync(path(artifact), { bigint: true });
    expect([after.ino, after.mtimeNs]).toEqual([file.ino, file.mtimeNs]);
    expect(snapshot().pending).toBeUndefined();
    recorded(done, 2, 5);
  },
  50000,
);

it("a troca do contrato na última resposta da retomada recusa antes do histórico", async () => {
  configure(fileContract);
  const first = await cli([write], { limit: 1 });
  const session = first.session_id;
  const before = snapshot().pending;
  const rejected = await cli(["stop"], {
    session,
    beforeLast: () => {
      configure({ ...fileContract, sha256: "0".repeat(64) });
    },
  });
  expect(rejected).toMatchObject({ ...denied, error: "CHAT_VERIFY_RECOVERY_MISMATCH" });
  expect(snapshot().pending).toEqual(before);
  expect(snapshot().history).toEqual([]);
  recorded(rejected, 1, 2);
}, 40000);

it.each([
  ["CHAT_EFFECT_FENCE_LOST", changeHolder],
  ["CHAT_EFFECT_STATE_ERROR", abortUsage],
  ["CHAT_EFFECT_STATE_ERROR", ignoreUsage],
  ["CHAT_EFFECT_FENCE_LOST", takeOver],
] as const)(
  "não alega persistência se o incremento falha por %s (%s)",
  async (error, query) => {
    const turn = await cli(["stop"], { beforeLast: sql(query) });
    expect(turn).toMatchObject({ ...denied, error, usage_total: tokens(1), cost: cost(1) });
    expect(turn).not.toHaveProperty("session");
    expect(JSON.stringify(turn)).not.toContain("privado");
    expect(snapshot().counts).toMatchObject({ input_tokens: 0, api_call_count: 0 });
    expect(snapshot().history).toEqual([]);
  },
  30000,
);

it("preserva ausência de uso, preço desconhecido e custo parcial ao retomar", async () => {
  const missing = await cli(["sem uso"]);
  expect(missing).toMatchObject({ ...denied, usage_total: null, cost: null });
  expect(missing).not.toHaveProperty("session");
  expect(snapshot().counts).toMatchObject({ input_tokens: 0, api_call_count: 0 });
  const session = missing.session_id;
  const priced = await resend(session, ["stop"]);
  recorded(priced, 1);
  fs.rmSync(join(home, "pricing.json"));
  const unknown = await resend(session, ["stop"]);
  expect(unknown).toMatchObject({
    ...denied,
    usage_total: tokens(1),
    cost: null,
    session: { ...totals(2, 1), cost: { ...cost(1), partial: true } },
  });
  expect(snapshot().counts).toMatchObject({
    ...totals(2, 1),
    actual_cost_usd: 25,
    estimated_cost_usd: 27,
  });
}, 50000);

it.each(["length", "tool_calls"] as const)(
  "não duplica o uso já contabilizado em %s",
  async (reason) => {
    const turn = await cli([read, reason]);
    expect(turn).toMatchObject(denied);
    recorded(turn, 2);
  },
  30000,
);

it.each([
  ["cancelamento", [], "guarda"],
  ["cancelamento", [read], "guarda"],
  ["troca", [], "guarda"],
  ["remoção", [], "guarda"],
  ["troca", [read], "guarda"],
  ["remoção", [read], "guarda"],
  ["troca", [read], "resposta"],
  ["remoção", [read], "resposta"],
  ["troca", [read, read], "resposta"],
  ["troca", [read, "stop"], "reenvio"],
  ["remoção", [read, "stop"], "reenvio"],
] as const)(
  "%s após %j impede o próximo POST na fase %s",
  async (change, steps, phase) => {
    const retry = phase === "reenvio";
    configure(fileContract);
    const first = await cli([write], { limit: 1 });
    const session = first.session_id;
    const before = snapshot().pending;
    const { ino, mtimeNs } = fs.statSync(path(artifact), { bigint: true });
    const veto = await cli(steps, {
      session,
      ...(retry ? { status: 503 as const } : {}),
      ...(phase === "guarda" ? { guard: change } : {}),
      beforeLast() {
        if (phase === "guarda") return;
        if (change === "remoção") fs.rmSync(path(contract));
        else configure({ ...fileContract, sha256: "0".repeat(64) });
      },
    });
    const measured = steps.length - Number(retry);
    expect(veto).toMatchObject({
      ...denied,
      error:
        change === "cancelamento"
          ? "conversation cancelled"
          : change === "remoção"
            ? "CHAT_VERIFY_INVALID_CONTRACT"
            : "CHAT_VERIFY_RECOVERY_MISMATCH",
      recovery: first.recovery,
      usage_total: measured ? tokens(measured) : null,
      tool_calls: Array.from({ length: measured }, () => ({ name: "read_file" })),
    });
    expect(snapshot().pending).toEqual(before);
    expect(snapshot().history).toEqual([]);
    expect(JSON.stringify(snapshot().notices)).not.toContain(request);
    expect(veto.stderr).not.toContain(request);
    const counts = { ...totals(1 + measured), api_call_count: 1 + steps.length };
    expect(snapshot().counts).toMatchObject({ ...counts, actual_cost_usd: cost(1 + measured).usd });
    if (!measured) expect(veto).not.toHaveProperty("session");
    else {
      const price = { ...cost(1 + measured), ...(retry ? { partial: true } : {}) };
      expect(veto).toMatchObject({ cost: cost(measured), session: { ...counts, cost: price } });
    }
    if (!retry) expect(veto).not.toHaveProperty("session.cost.partial");
    configure(fileContract);
    const done = await cli([read, "stop"], { session });
    expect(done).toMatchObject({ ...accepted, recovery: { status: "reconciled" } });
    expect(snapshot().counts).toMatchObject({
      ...totals(3 + measured),
      api_call_count: 3 + steps.length,
    });
    expect(snapshot().pending).toBeUndefined();
    expect(fs.statSync(path(artifact), { bigint: true })).toMatchObject({ ino, mtimeNs });
  },
  60000,
);

it("mantém a falha HTTP remota distinta de um veto local mesmo com o mesmo texto", async () => {
  configure(fileContract);
  const first = await cli([write], { limit: 1 });
  const failed = await cli([read, "stop"], {
    session: first.session_id,
    status: 400,
    beforeLast() {
      fs.rmSync(path(contract));
    },
  });
  expect(failed).toMatchObject({
    ...denied,
    error: "CHAT_EFFECT_PROVIDER_FAILED (unknown, HTTP 400)",
    usage_total: tokens(1),
    recovery: first.recovery,
  });
  expect(failed).toHaveProperty("session.cost.partial", true);
  expect(snapshot().counts).toMatchObject({ ...totals(2), api_call_count: 3 });
  expect(snapshot().history).toEqual([]);
}, 40000);

it.each([
  ["recusa de comando", [read, "stop"], 1],
  ["recusa de comando", [read, "stop"], 2],
  ["limite de iterações", [read, read], 1],
  ["ferramenta incompleta", [read, "tool_calls"], 2],
  ["corte", [read, "length"], 2],
  ["aceite de arquivo", [write, "stop"], 1],
] as const)(
  "distingue duas chamadas de uma medição em %s (%j, sem uso na %i)",
  async (mode, steps, missingUsage) => {
    const success = mode === "aceite de arquivo";
    if (success) configure(fileContract);
    const turn = await cli(steps, { missingUsage, limit: 2 });
    expect(turn).toMatchObject(success ? accepted : denied);
    const counts = { ...totals(1), api_call_count: 2 };
    expect(snapshot().counts).toMatchObject({
      ...counts,
      actual_cost_usd: 25,
      estimated_cost_usd: 27,
    });
    expect(turn).toMatchObject({
      usage_total: tokens(1),
      cost: cost(1),
      session: { ...counts, cost: { ...cost(1), partial: true } },
    });
  },
  30000,
);

it.each([
  ["limite de iterações", [read]],
  ["lote incompleto", ["tool_calls"]],
  ["lote incompleto depois de leitura", [read, "tool_calls"]],
  ["corte com texto parcial", ["length"]],
] as const)(
  "protege o consumo sob posse em %s",
  async (_, steps) => {
    const turn = await cli(steps, {
      limit: steps.length,
      beforeLast: sql(changeHolder),
    });
    expect(snapshot().counts).toMatchObject({ input_tokens: 0, api_call_count: 0 });
    expect(snapshot().history).toEqual([]);
    expect(turn).toMatchObject({
      ...denied,
      error: "CHAT_EFFECT_FENCE_LOST",
      usage_total: tokens(steps.length),
      cost: cost(steps.length),
      tool_calls: steps[0] === read ? [{ name: "read_file" }] : [],
    });
    expect(turn).not.toHaveProperty("session");
  },
  30000,
);

it.each([
  ["tool_calls", "CHAT_EFFECT_STATE_ERROR", ignoreUsage],
  ["length", "CHAT_EFFECT_FENCE_LOST", takeOver],
  ["length", "CHAT_EFFECT_STATE_ERROR", ignoreUsage],
  ["stop", "CHAT_EFFECT_FENCE_LOST", takeOver],
  ["stop", "CHAT_EFFECT_STATE_ERROR", ignoreUsage],
  ["stop", "CHAT_EFFECT_STATE_ERROR", abortUsage],
  ["stop", "CHAT_EFFECT_STATE_ERROR", suppress("INSERT ON messages")],
  ["stop", "CHAT_EFFECT_FENCE_LOST", suppress("UPDATE OF chat_request_id ON sessions")],
] as const)(
  "desfaz histórico e consumo juntos em %s se falhar por %s (%s)",
  async (step, error, query) => {
    if (step === "stop") configure(fileContract);
    const turn = await cli([read, step], { beforeLast: sql(query) });
    expect(snapshot().counts).toMatchObject({
      input_tokens: 0,
      api_call_count: 0,
      message_count: 0,
      chat_request_id: null,
    });
    expect(snapshot().history).toEqual([]);
    expect(turn).toMatchObject({
      ...denied,
      error,
      usage_total: tokens(2),
      cost: cost(2),
      tool_calls: [{ name: "read_file" }],
    });
    expect(turn).not.toHaveProperty("session");
  },
  30000,
);

// O histórico e a leitura cabem separadamente. Juntos exigem resumir o
// primeiro par antes da resposta final, sem compactar o pedido em curso.
async function prepareCompaction() {
  const content = "parcela 42. ".repeat(800);
  const rule = { artifact, sha256: createHash("sha256").update(content).digest("hex") };
  configure(rule);
  const first = await cli([tool("write_file", { path: artifact, content })], { limit: 1 });
  const session = first.session_id;
  state((db) => {
    const insert = db.prepare(
      "INSERT INTO messages(session_id, role, content, timestamp) VALUES (?, ?, ?, ?)",
    );
    for (let i = 0; i < 5; i++) {
      insert.run(session, "user", i ? "pergunta" : "dados ".repeat(2500), i * 2);
      insert.run(session, "assistant", "resposta", i * 2 + 1);
    }
    db.exec("UPDATE sessions SET message_count = 10");
  });
  return { session, rule, first, before: snapshot() };
}

it.each(["principal", "auxiliar"] as const)(
  "compactação pelo modelo %s mantém o veto local antes do resumo sem consumir a pendência",
  async (compact) => {
    const { session, rule, first, before } = await prepareCompaction();
    const { ino, mtimeNs } = fs.statSync(path(artifact), { bigint: true });
    const failed = await cli([read], { session, compact, beforeLast: configure });
    expect(failed).toMatchObject({
      ...denied,
      error: "CHAT_VERIFY_RECOVERY_MISMATCH",
      recovery: first.recovery,
      tool_calls: [{ name: "read_file" }],
      usage_total: tokens(1),
    });
    expect(failed.stderr).not.toContain("compaction.aux_fallback");
    expect(failed.stderr).not.toContain(request);
    expect(snapshot().history).toEqual(before.history);
    expect(snapshot().pending).toEqual(before.pending);
    expect(JSON.stringify(snapshot().notices)).not.toContain(request);
    expect(snapshot().counts).toMatchObject({ ...tokens(2), api_call_count: 2 });
    expect(failed).toMatchObject({ session: { ...tokens(2), api_call_count: 2 } });
    configure(rule);
    const done = await cli([read, "stop"], { session });
    expect(done).toMatchObject({ ...accepted, recovery: { status: "reconciled" } });
    expect(snapshot().pending).toBeUndefined();
    expect(snapshot().counts).toMatchObject({ ...tokens(4), api_call_count: 4 });
    expect(fs.statSync(path(artifact), { bigint: true })).toMatchObject({ ino, mtimeNs });
  },
  40000,
);

it.each(["principal", "auxiliar"] as const)(
  "compactação pelo modelo %s sem veto contabiliza o resumo no canal correto",
  async (compact) => {
    const { session } = await prepareCompaction();
    const auxCalls = Number(compact === "auxiliar");
    const done = await cli([read, "stop", "stop"], { session, compact, auxCalls });
    expect(done.stderr).toContain("event: session.compacted");
    expect(done.posts[1]).toContain(auxCalls ? "deepseek-flash" : "probe");
    expect(done.posts[1]).not.toContain(request);
    expect(done).toMatchObject({
      ...accepted,
      usage_total: tokens(3),
      ...(auxCalls ? { aux_calls: 1 } : {}),
    });
    expect(snapshot().counts).toMatchObject({
      ...tokens(4 - auxCalls),
      api_call_count: 4 - auxCalls,
    });
    expect(snapshot().pending).toBeUndefined();
  },
  30000,
);

it("compactação preserva a leitura medida sem gravar se perder a posse antes do resumo", async () => {
  const { session, before } = await prepareCompaction();
  const failed = await cli([read], {
    session,
    compact: "principal",
    beforeLast: sql(changeHolder),
  });
  expect(failed).toMatchObject({
    ...denied,
    error: "CHAT_EFFECT_FENCE_LOST",
    usage_total: tokens(1),
    cost: cost(1),
    tool_calls: [{ name: "read_file" }],
  });
  expect(failed).not.toHaveProperty("session");
  expect(snapshot().counts).toEqual(before.counts);
  expect(snapshot().history).toEqual(before.history);
  expect(snapshot().pending).toMatchObject({
    pending: before.pending?.pending,
    receipt: before.pending?.receipt,
    intent_json: before.pending?.intent_json,
    holder: "outro",
  });
}, 30000);

it.each([false, true])(
  "compactação conta só o resumo principal já iniciado (reenvio vetado %s)",
  async (retry) => {
    const { session, before } = await prepareCompaction();
    const failed = await cli([read, "stop"], {
      session,
      compact: "principal",
      ...(retry ? { status: 503 as const } : {}),
      beforeLast: configure,
    });
    expect(failed).toMatchObject({ ...denied, error: "CHAT_VERIFY_RECOVERY_MISMATCH" });
    if (retry) {
      expect(failed).toMatchObject({
        usage_total: tokens(1),
        session: { cost: { partial: true } },
      });
      expect(snapshot().counts).toMatchObject({ ...totals(2), api_call_count: 3 });
      expect(snapshot().history).toEqual(before.history);
    } else {
      expect(failed.stderr).toContain("event: session.compacted");
      recorded(failed, 2, 3);
    }
    expect(snapshot().pending).toEqual(before.pending);
  },
  30000,
);

it("compactação não retém o pedido expirado nem cobra o resumo vetado", async () => {
  const { session, before } = await prepareCompaction();
  const failed = await cli([read], {
    session,
    compact: "principal",
    beforeLast: sql("UPDATE chat_effects SET intent_expires_ms=1"),
  });
  expect(failed).toMatchObject({ ...denied, error: "CHAT_EFFECT_INTENT_INVALID" });
  recorded(failed, 1, 2);
  expect(snapshot().history).toEqual(before.history);
  expect(snapshot().pending).toEqual({
    ...before.pending,
    intent_expires_ms: null,
    intent_json: '{"version":1,"status":"expired"}',
  });
}, 30000);

it("compactação distingue a falha de gravação do veto sem expor a reserva", async () => {
  const { session, before } = await prepareCompaction();
  const failed = await cli([read], {
    session,
    compact: "auxiliar",
    beforeLast() {
      configure(fileContract);
      state((db) => db.exec(abortUsage));
    },
  });
  expect(failed).toMatchObject({
    ...denied,
    error: "CHAT_EFFECT_STATE_ERROR",
    usage_total: tokens(1),
  });
  expect(failed).not.toHaveProperty("session");
  expect(failed.stderr).toContain("CHAT_VERIFY_RECOVERY_MISMATCH");
  expect(failed.stderr).not.toContain(request);
  expect(JSON.stringify(failed)).not.toContain("privado");
  expect(snapshot().counts).toEqual(before.counts);
  expect(snapshot().pending).toEqual(before.pending);
  expect(snapshot().history).toEqual(before.history);
}, 30000);
