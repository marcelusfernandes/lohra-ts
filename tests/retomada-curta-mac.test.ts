import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ToolRegistry } from "../src/tools/index.js";
import { runChat } from "../src/commands/chat.js";
import { NativeChatHttpPort } from "../src/transports/index.js";

const original =
  'Grave entrega.txt com "ok" com dois BOM e uma quebra de linha.\nReleia e informe o código privado M03.';
const artifact = "entrega.txt";
const content = "\uFEFF\uFEFFok\n";
const contract = "regra-privada.json";
const sha256 = createHash("sha256").update(content).digest("hex");
const flags = ["--json", "--no-input", "--provider", "ollama", "--model", "probe"];
let base: string;
let cwd: string;
let home: string;

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "lohra-releitura-")));
  cwd = join(base, "projeto");
  home = join(base, "perfil");
  mkdirSync(cwd);
  writeFileSync(join(cwd, contract), JSON.stringify({ artifact, sha256, reread: true }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

function environment(url = "http://127.0.0.1:1") {
  return {
    HOME: base,
    PATH: process.env.PATH ?? "",
    SHELL: "/bin/sh",
    TMPDIR: base,
    LOHRA_HOME: home,
    CODEX_HOME: join(base, ".codex"),
    LOHRA_NO_WIZARD: "1",
    LOHRA_PROVIDER_BASE_URL: url + "/v1",
    LOHRA_OLLAMA_CONNECT_URL: url + "/tags",
  };
}

function state<T>(fn: (db: Database.Database) => T): T {
  const db = new Database(join(home, "state.db"), { fileMustExist: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function history() {
  return state((db) =>
    db.prepare("SELECT content FROM messages WHERE role='user' ORDER BY id").pluck().all(),
  );
}

function pending() {
  return state((db) => db.prepare("SELECT * FROM chat_effects").get()) as {
    session_id: string;
    pending: string;
    intent_json: string;
    receipt: string;
    intent_expires_ms: number;
  };
}

function call(name: string, args: object) {
  return {
    id: "id-" + name,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
}

const write = call("write_file", { path: artifact, content });
const read = call("read_file", { path: artifact });
function reply(...calls: ReturnType<typeof call>[]) {
  return {
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    body: Buffer.from(
      JSON.stringify({
        choices: [
          {
            finish_reason: calls.length ? "tool_calls" : "stop",
            message: {
              role: "assistant",
              content: calls.length ? null : "Reli o arquivo.",
              ...(calls.length ? { tool_calls: calls } : {}),
            },
          },
        ],
        usage: { prompt_tokens: 7, completion_tokens: 2 },
      }),
    ),
  };
}

// O preload só roda no filho direto do teste com a CLI indicada. O contador
// observa o filesystem, inclusive a gravação por descritor de --verify.
const preload = `
import fs from "node:fs";
import { resolve } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { ChatEffects } from "${new URL("../src/state/chat-effects.ts", import.meta.url).href}";
if (process.argv[1] !== process.env.CLI || process.ppid !== Number(process.env.TEST_PID))
  throw new Error("processo de teste inesperado");
const target = resolve("${artifact}");
const write = fs.writeFileSync;
fs.writeFileSync = function(path, ...rest) {
  const result = write(path, ...rest);
  if (fs.existsSync(target)) {
    const dest = fs.statSync(target, {bigint:true});
    const fd = typeof path === "number" ? fs.fstatSync(path, {bigint:true}) : null;
    if (fd ? fd.dev === dest.dev && fd.ino === dest.ino : typeof path === "string" && resolve(path) === target)
      fs.appendFileSync(process.env.TRACE, "x");
  }
  return result;
};
const read = fs.readFileSync;
fs.readFileSync = function(path, ...rest) {
  const result = read(path, ...rest);
  if (typeof path === "string" && resolve(path) === target)
    fs.appendFileSync(process.env.TRACE + "-leituras", "r");
  return result;
};
syncBuiltinESMExports();
if (process.env.STOP === "record") {
  const original = ChatEffects.prototype.record;
  ChatEffects.prototype.record = function(...args) {
    original.apply(this, args);
    process.kill(process.pid, "SIGKILL");
  };
}
`;

function observed() {
  const file = join(cwd, artifact);
  const { dev, ino, mtimeNs, ctimeNs } = statSync(file, { bigint: true });
  const writes = readFileSync(join(base, "escritas"), "utf8").length;
  return { dev, ino, mtimeNs, ctimeNs, writes, bytes: readFileSync(file, "utf8") };
}

async function cli(url: string, stop: string, ...args: string[]) {
  const loader = join(base, "probe.mjs");
  writeFileSync(loader, preload);
  const entry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const child = spawn(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), "--import", loader, entry, ...args],
    {
      cwd,
      env: {
        ...environment(url),
        TRACE: join(base, "escritas"),
        STOP: stop,
        CLI: entry,
        TEST_PID: String(process.pid),
      },
      timeout: 20000,
    },
  );
  let stdout = "",
    stderr = "";
  child.stdout.setEncoding("utf8").on("data", (s: string) => {
    stdout += s;
  });
  child.stderr.setEncoding("utf8").on("data", (s: string) => {
    stderr += s;
  });
  const [code, signal] = (await once(child, "close")) as [number | null, string | null];
  return { code, signal, stdout, stderr };
}

it.each(["continue", "continue e releia entrega.txt"])(
  "SIGKILL, doctor, controle sem leitura e retomada por %s",
  async (next) => {
    const bodies: string[] = [];
    let steps = [reply(write)];
    const server = createServer((req, res) => {
      if (req.method !== "POST") {
        req.resume();
        res.end('{"models":[]}');
        return;
      }
      let body = "";
      req.setEncoding("utf8").on("data", (chunk: string) => {
        body += chunk;
      });
      req.on("end", () => {
        bodies.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end((steps.shift() ?? reply()).body);
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("porta ausente");
      const url = "http://127.0.0.1:" + String(address.port);
      const args = ["chat", ...flags, "--verify", contract];
      writeFileSync(join(base, "escritas-leituras"), "");
      const reads = () => readFileSync(join(base, "escritas-leituras"), "utf8");
      const first = await cli(url, "record", ...args, original);
      expect(first, first.stderr).toMatchObject({ code: null, signal: "SIGKILL", stdout: "" });
      const before = observed();
      expect(before).toMatchObject({ writes: 1, bytes: content });
      const row = pending();
      expect(JSON.parse(row.intent_json)).toMatchObject({
        request: original,
        obligations: ["write_file", "read_file"],
      });
      expect(row.receipt).not.toContain("código privado");
      const doctor = await cli(url, "", "doctor", "--pending-effects", "--json");
      expect(doctor.code, doctor.stderr).toBe(0);
      const found = JSON.parse(doctor.stdout) as { pending_effects: { session_id: string }[] };
      expect(found).toEqual({
        pending_effects: [{ session_id: row.session_id, active: false }],
        truncated: false,
      });
      const session = found.pending_effects[0]?.session_id ?? "";
      const resume = () => cli(url, "", ...args, "--session", session, next);
      const denied = await resume();
      expect(denied.code, denied.stderr).toBe(1);
      expect(JSON.parse(denied.stdout)).toMatchObject({
        completed: false,
        error: "CHAT_VERIFY_MISSING_REREAD",
        delivery_status: "failed",
        receipt: { proof: "reconciled", reread: "pending" },
        recovery: { status: "pending", id: row.pending },
      });
      expect(history()).toEqual([]);
      expect(pending().intent_json).toBe(row.intent_json);
      expect(reads()).toBe("");
      expect(observed()).toEqual(before);
      steps = [reply(read), reply()];
      const done = await resume();
      expect(done.code, done.stderr).toBe(0);
      expect(JSON.parse(done.stdout)).toMatchObject({
        session_id: session,
        completed: true,
        input: next,
        error: null,
        delivery_status: "validated",
        receipt: { proof: "reconciled", reread: "verified", attempts: 0 },
        recovery: { status: "reconciled" },
        tool_calls: [{ name: "read_file" }],
      });
      expect(reads()).toBe("r");
      expect(observed()).toEqual(before);
      expect(history()).toEqual([next]);
      expect(pending()).toBeUndefined();
      expect(bodies).toHaveLength(4);
      for (const body of bodies.slice(1)) {
        expect(body.split("código privado")).toHaveLength(2);
        expect(body).not.toContain(sha256);
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    }
  },
  90000,
);

function model(...steps: ReturnType<typeof reply>[]) {
  const post = vi.spyOn(NativeChatHttpPort.prototype, "post");
  for (const step of steps) post.mockResolvedValueOnce(step);
  return post.mockResolvedValue(reply());
}

async function chat(session?: string, verify = true, acknowledge?: string) {
  const env = environment();
  const result = await runChat({
    input: session ? "continue" : original,
    cwd,
    environment: env,
    home,
    codexHome: env.CODEX_HOME,
    flags: new Map<string, string | true>([
      ["--provider", "ollama"],
      ["--model", "probe"],
      ["--json", true],
      ...(verify ? [["--verify", contract] as const] : []),
      ...(session ? [["--session", session] as const] : []),
      ...(acknowledge ? [["--ack-effects", acknowledge] as const] : []),
    ]),
  });
  return {
    code: result.code,
    ...(JSON.parse(result.stdout) as {
      receipt?: object;
      error: string | null;
      tool_calls: { name: string; result: string }[];
    }),
  };
}

const left = {
  code: 1,
  completed: false,
  delivery_status: "failed",
  recovery: { status: "pending" },
  receipt: { reread: "pending" },
};
const other = call("read_file", { path: "outro.txt" });
it.each([
  ["só texto", [reply(write)]],
  ["outro arquivo idêntico", [reply(write), reply(other)]],
  ["antes da escrita", [reply(read), reply(write)]],
  ["no lote da escrita", [reply(write, read)]],
  ["nova tentativa de escrita", [reply(write), reply(read), reply(write)]],
] as const)("conserva a obrigação no turno original com %s", async (_, steps) => {
  writeFileSync(join(cwd, artifact), content);
  writeFileSync(join(cwd, "outro.txt"), content);
  const post = model(...steps);
  const denied = await chat();
  expect(denied).toMatchObject({ ...left, error: "CHAT_VERIFY_MISSING_REREAD" });
  expect(denied.receipt).toMatchObject({ proof: "write_file" });
  expect(history()).toEqual([]);
  const row = pending();
  post.mockResolvedValueOnce(reply(write));
  const suppressed = await chat(row.session_id);
  expect(suppressed).toMatchObject({ ...left, error: "CHAT_VERIFY_MISSING_REREAD" });
  expect(suppressed.tool_calls[0]?.result).toContain("suppressed");
  expect(pending().intent_json).toBe(row.intent_json);
  post.mockResolvedValueOnce(reply(read));
  expect(await chat(row.session_id)).toMatchObject({
    code: 0,
    receipt: { proof: "reconciled", reread: "verified" },
  });
  expect(pending()).toBeUndefined();
});

it("aceita o resultado completo de read_file com os dois BOM no turno original", async () => {
  model(reply(write), reply(read));
  const done = await chat();
  expect(done).toMatchObject({
    code: 0,
    completed: true,
    error: null,
    delivery_status: "validated",
  });
  expect(done.receipt).toEqual({
    proof: "write_file",
    mode: "sha256",
    checks: 1,
    attempts: 1,
    reread: "verified",
  });
  expect(JSON.parse(done.tool_calls[1]?.result ?? "{}")).toMatchObject({
    utf8_bom: true,
    data: "\uFEFFok\n",
    truncated: false,
  });
  expect(pending()).toBeUndefined();
});

it("aplica a obrigação também a checks e permite corrigir antes da leitura", async () => {
  writeFileSync(
    join(cwd, contract),
    JSON.stringify({
      artifact,
      reread: true,
      args: { itens: [{}] },
      checks: [{ op: "count", input: "itens", node: "result", field: "n" }],
    }),
  );
  model(
    reply(write),
    reply(call("write_file", { path: artifact, content: '{"n":1}' })),
    reply(read),
  );
  expect(await chat()).toMatchObject({
    code: 0,
    receipt: { mode: "checks", attempts: 2, reread: "verified" },
  });
});

it.each([false, "true", 1, null, []])(
  "rejeita reread=%j antes de chamar o provedor",
  async (reread) => {
    const post = model();
    writeFileSync(join(cwd, contract), JSON.stringify({ artifact, sha256, reread }));
    expect(await chat()).toMatchObject({ code: 1, error: "CHAT_VERIFY_INVALID_CONTRACT" });
    expect(post).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "o corte não consome a intenção nem o histórico (retomada %s)",
  async (resume) => {
    const cut = reply();
    cut.body = Buffer.from(cut.body.toString().replace('"stop"', '"length"'));
    const post = model(reply(write), ...(resume ? [reply()] : []), cut);
    if (resume) expect(await chat()).toMatchObject(left);
    const denied = await chat(resume ? pending().session_id : undefined);
    expect(denied).toMatchObject({
      ...left,
      stop_reason: "length",
      usage_total: { input_tokens: resume ? 7 : 14 },
    });
    expect(history()).toEqual([]);
    const row = pending();
    expect(row.intent_json).toContain("código privado");
    post.mockResolvedValueOnce(reply(read));
    expect(await chat(row.session_id)).toMatchObject({ code: 0, receipt: { reread: "verified" } });
  },
);

it("a leitura real truncada não é evidência, nem na recuperação", async () => {
  const long = "z".repeat(100001);
  writeFileSync(
    join(cwd, contract),
    JSON.stringify({
      artifact,
      sha256: createHash("sha256").update(long).digest("hex"),
      reread: true,
    }),
  );
  const post = model(reply(call("write_file", { path: artifact, content: long })), reply(read));
  const denied = await chat();
  expect(denied).toMatchObject(left);
  expect(denied.tool_calls[1]?.result).toContain('"truncated":true');
  const row = pending();
  post.mockResolvedValueOnce(reply(read));
  expect(await chat(row.session_id)).toMatchObject({ ...left, error: "CHAT_EFFECT_READ_FAILED" });
  expect(pending().intent_json).toEqual(row.intent_json);
});

it.each([
  { data: "\uFEFFok\n", utf8_bom: undefined },
  { data: "outros bytes" },
  { path: "outro.txt" },
  { truncated: undefined },
  { suppressed: true },
  { error: "falha" },
  { ok: false },
])("o resultado inconsistente %j não vale mesmo com digest correto", async (patch) => {
  const post = model(reply(write));
  expect(await chat()).toMatchObject(left);
  const row = pending();
  vi.spyOn(ToolRegistry.prototype, "dispatch").mockResolvedValueOnce(
    JSON.stringify({
      ok: true,
      path: artifact,
      data: content.slice(1),
      utf8_bom: true,
      truncated: false,
      ...patch,
    }),
  );
  post.mockResolvedValueOnce(reply(read));
  expect(await chat(row.session_id)).toMatchObject(left);
  expect(pending().intent_json).toBe(row.intent_json);
});

it("preserva o vínculo com a intenção e o contrato antes de consultar o provedor", async () => {
  const post = model(reply(write));
  expect(await chat()).toMatchObject(left);
  const row = pending();
  const file = join(cwd, contract);
  const bytes = readFileSync(file, "utf8");
  expect(await chat(row.session_id, false)).toMatchObject({ code: 1 });
  writeFileSync(file, bytes + " ");
  expect(await chat(row.session_id)).toMatchObject({ code: 1 });
  writeFileSync(file, bytes);
  state((db) =>
    db
      .prepare("UPDATE chat_effects SET intent_json=?")
      .run(row.intent_json.replace(',"read_file"', "")),
  );
  expect(await chat(row.session_id)).toMatchObject({ code: 1 });
  expect(post).toHaveBeenCalledTimes(2);
  expect(history()).toEqual([]);
});

it("não promove um recibo legado sem intenção a prova de releitura", async () => {
  const file = join(cwd, contract);
  writeFileSync(file, JSON.stringify({ artifact, sha256 }));
  const post = model(reply(write), { ...reply(), status: 400 });
  expect(await chat()).toMatchObject({ code: 1 });
  const row = pending();
  state((db) => db.exec("UPDATE chat_effects SET intent_json=NULL, intent_expires_ms=NULL"));
  writeFileSync(file, JSON.stringify({ artifact, sha256, reread: true }));
  expect(await chat(row.session_id)).toMatchObject(left);
  expect(post).toHaveBeenCalledTimes(2);
  writeFileSync(file, JSON.stringify({ artifact, sha256 }));
  expect(await chat(row.session_id)).toMatchObject({ code: 0, receipt: { proof: "reconciled" } });
});

it("expirar a cópia privada não permite liberar a obrigação sem contrato", async () => {
  const post = model(reply(write));
  expect(await chat()).toMatchObject(left);
  const row = pending();
  vi.spyOn(Date, "now").mockReturnValue(row.intent_expires_ms);
  expect(await chat(row.session_id, false)).toMatchObject({
    code: 1,
    recovery: { status: "pending" },
  });
  expect(await chat(row.session_id)).toMatchObject(left);
  expect(post).toHaveBeenCalledTimes(2);
  expect(pending().intent_json).toContain("expired");
  expect(await chat(row.session_id, false, row.pending)).toMatchObject({
    code: 0,
    completed: false,
    recovery: { status: "acknowledged" },
  });
  expect(pending()).toBeUndefined();
});

it("substituir o destino com bytes idênticos após a leitura impede o commit", async () => {
  const post = model(reply(write), reply(read));
  post.mockImplementationOnce(() => {
    const file = join(cwd, artifact);
    rmSync(file);
    writeFileSync(file, content);
    return Promise.resolve(reply());
  });
  expect(await chat()).toMatchObject({
    code: 1,
    completed: false,
    recovery: { status: "pending" },
  });
  expect(history()).toEqual([]);
  expect((await chat(pending().session_id)).error).toBe("CHAT_EFFECT_UNCERTAIN");
});

it("recusa troca dos bytes do contrato após a leitura original", async () => {
  const post = model(reply(write), reply(read));
  post.mockImplementationOnce(() => {
    const path = join(cwd, contract);
    writeFileSync(path, readFileSync(path, "utf8") + " ");
    return Promise.resolve(reply());
  });
  expect(await chat()).toMatchObject({
    code: 1,
    completed: false,
    recovery: { status: "pending" },
  });
  expect(history()).toEqual([]);
  expect(pending().intent_json).toContain("código privado");
});

it("uma queda após efeito opaco exige resolução explícita", async () => {
  const post = model(reply(call("terminal", { command: "echo a" })), reply(write), {
    ...reply(),
    status: 400,
  });
  expect(await chat()).toMatchObject({ code: 1, recovery: { status: "pending" } });
  const row = pending();
  post.mockClear();
  expect(await chat(row.session_id)).toMatchObject({ code: 1, error: "CHAT_EFFECT_UNCERTAIN" });
  expect(post).not.toHaveBeenCalled();
  expect(await chat(row.session_id, false, row.pending)).toMatchObject({
    code: 0,
    completed: false,
  });
});

// Tarifas artificiais permitem conferir o custo do cache e do raciocínio
// separadamente, sem depender da tabela de preços do modelo.
function prices() {
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, "pricing.json"),
    JSON.stringify({
      ollama: {
        probe: {
          input_usd: 1000000,
          output_usd: 2000000,
          cached_input_usd: 500000,
          reasoning_usd: 1000000,
        },
      },
    }),
  );
}
function measured(...calls: ReturnType<typeof call>[]) {
  const response = reply(...calls);
  response.body = Buffer.from(
    response.body
      .toString()
      .replace(
        '"completion_tokens":2',
        '"completion_tokens":2,"cached_tokens":3,"completion_tokens_details":{"reasoning_tokens":1}',
      ),
  );
  return response;
}
function tokens(n: number) {
  return {
    input_tokens: 4 * n,
    output_tokens: 2 * n,
    cache_read_tokens: 3 * n,
    reasoning_tokens: n,
  };
}
function accumulated(n: number) {
  return {
    ...tokens(n),
    cache_write_tokens: 0,
    api_call_count: n,
    priced_call_count: n,
    cost: { usd: n * 10.5, gross_usd: n * 12 },
  };
}
function checkAccounting(n: number) {
  const { cost, ...session } = accumulated(n);
  expect(state((db) => db.prepare("SELECT * FROM sessions").get())).toMatchObject({
    ...session,
    actual_cost_usd: cost.usd,
    estimated_cost_usd: cost.gross_usd,
  });
}

it.each(["texto", "corte", "suprimida", "outro destino"])(
  "soma o consumo uma vez sem confirmar o pedido e depois acumula o sucesso (%s)",
  async (mode) => {
    prices();
    const first = measured();
    first.body = Buffer.from(first.body.toString().replace('"stop"', '"length"'));
    const post = model(measured(write), first);
    expect(await chat()).toMatchObject({
      ...left,
      api_calls: 2,
      stop_reason: "length",
      output: null,
      usage_total: tokens(2),
      cost: accumulated(2).cost,
      session: accumulated(2),
    });
    checkAccounting(2);
    const row = pending();
    const calls = mode === "suprimida" ? 2 : 1;
    if (mode === "suprimida") post.mockResolvedValueOnce(measured(write));
    post.mockResolvedValueOnce(
      mode === "corte" ? first : mode === "outro destino" ? measured(other) : measured(),
    );
    const denied = await chat(row.session_id);
    expect(denied).toMatchObject({
      ...left,
      api_calls: calls,
      usage_total: tokens(calls),
      cost: accumulated(calls).cost,
      session: accumulated(2 + calls),
    });
    checkAccounting(2 + calls);
    expect(history()).toEqual([]);
    expect(pending().intent_json).toBe(row.intent_json);
    expect(pending().receipt).toBe(row.receipt);
    post.mockResolvedValueOnce(measured(read)).mockResolvedValueOnce(measured());
    expect(await chat(row.session_id)).toMatchObject({
      code: 0,
      error: null,
      api_calls: 2,
      usage_total: tokens(2),
      session: accumulated(4 + calls),
    });
    checkAccounting(4 + calls);
    expect(history()).toEqual(["continue"]);
    expect(pending()).toBeUndefined();
  },
);

it.each([
  ["CHAT_EFFECT_FENCE_LOST", "UPDATE chat_effects SET holder='outro'"],
  [
    "CHAT_EFFECT_FENCE_LOST",
    "CREATE TRIGGER takeover AFTER UPDATE OF input_tokens ON sessions BEGIN UPDATE chat_effects SET holder='outro'; END",
  ],
  [
    "CHAT_EFFECT_STATE_ERROR",
    "CREATE TRIGGER ignore_cost BEFORE UPDATE OF input_tokens ON sessions BEGIN SELECT RAISE(IGNORE); END",
  ],
  [
    "CHAT_EFFECT_STATE_ERROR",
    "CREATE TRIGGER falha BEFORE UPDATE OF input_tokens ON sessions BEGIN SELECT RAISE(ABORT,'código privado'); END",
  ],
] as const)("preserva o consumo do turno sem confirmar a recusa após %s", async (error, sql) => {
  prices();
  const post = model(measured(write), measured());
  expect(await chat()).toMatchObject(left);
  const row = pending();
  post.mockResolvedValueOnce(measured(write)).mockImplementationOnce(() => {
    state((db) => db.exec(sql));
    return Promise.resolve(measured());
  });
  const denied = await chat(row.session_id);
  expect(denied).toMatchObject({
    code: 1,
    completed: false,
    error,
    api_calls: 2,
    usage_total: tokens(2),
    cost: accumulated(2).cost,
    tool_calls: [{ name: "write_file" }],
    receipt: { reread: "pending" },
    delivery_status: "failed",
  });
  expect(denied).not.toHaveProperty("session");
  expect(JSON.stringify(denied)).not.toContain("código privado");
  checkAccounting(2);
  expect(history()).toEqual([]);
  expect(pending().intent_json).toEqual(row.intent_json);
  expect(pending().receipt).toEqual(row.receipt);
});
