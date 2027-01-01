import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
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
import { enable, writeTokens } from "../src/auth/index.js";
import { runChat } from "../src/commands/chat.js";
import { NativeChatHttpPort } from "../src/transports/index.js";

const original =
  'Grave entrega.txt com "ok" e uma quebra de linha.\nReleia e informe o código privado M03.';
const artifact = "entrega.txt";
const content = "ok\n";
const contract = "regra-privada.json";
const sha256 = createHash("sha256").update(content).digest("hex");
const flags = ["--json", "--no-input", "--provider", "ollama", "--model", "probe"];
let base: string;
let cwd: string;
let home: string;

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "lohra-unica-")));
  cwd = join(base, "projeto");
  home = join(base, "perfil");
  mkdirSync(cwd);
  writeFileSync(join(cwd, contract), JSON.stringify({ artifact, sha256 }));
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
    intent_json: string | null;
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
              content: calls.length ? null : "fim",
              ...(calls.length ? { tool_calls: calls } : {}),
            },
          },
        ],
        usage: { prompt_tokens: 7, completion_tokens: 2 },
      }),
    ),
  };
}

interface Request {
  messages: { role: string; content: string | null }[];
  tools: { function: { name: string } }[];
}

function messages(raw: string) {
  return (JSON.parse(raw) as Request).messages;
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
syncBuiltinESMExports();
const phase = process.env.STOP;
if (phase === "record" || phase === "commit") {
  const original = ChatEffects.prototype[phase];
  ChatEffects.prototype[phase] = function(...args) {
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

it.each([
  ["record", "continue", true],
  ["record", "continue e releia entrega.txt", false],
  ["commit", "continue", true],
] as const)(
  "SIGKILL após %s e retomada com %s (contrato %s)",
  async (phase, next, verify) => {
    const bodies: Request[] = [];
    let steps = [reply(write), reply()];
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
        bodies.push(JSON.parse(body) as Request);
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
      const chat = ["chat", ...flags, ...(verify ? ["--verify", contract] : [])];
      const first = await cli(url, phase, ...chat, original);
      expect(first, first.stderr).toMatchObject({ code: null, signal: "SIGKILL", stdout: "" });
      const before = observed();
      expect(before).toMatchObject({ writes: 1, bytes: content });
      const row = pending();
      const prior = phase === "commit" ? [original] : [];
      expect(history()).toEqual(prior);
      expect(row.intent_json).toContain(phase === "commit" ? '"committed"' : "código privado");
      const doctor = await cli(url, "", "doctor", "--pending-effects", "--json");
      expect(doctor.code, doctor.stderr).toBe(0);
      const found = JSON.parse(doctor.stdout) as { pending_effects: { session_id: string }[] };
      expect(found).toEqual({
        pending_effects: [{ session_id: row.session_id, active: false }],
        truncated: false,
      });
      const session = found.pending_effects[0]?.session_id ?? "";
      expect(pending()).toEqual(row);
      const system = bodies[0]?.messages[0];
      expect(system?.role).toBe("system");
      const previous = bodies.length;
      steps = [reply(write), reply(read), reply()];
      const done = await cli(url, "", ...chat, "--session", session, next);
      expect(done.code, done.stderr).toBe(0);
      expect(JSON.parse(done.stdout) as unknown).toMatchObject({
        session_id: session,
        input: next,
        error: null,
        recovery: { status: "reconciled" },
        tool_calls: [
          { name: "write_file", result: expect.stringContaining("suppressed") as unknown },
          { name: "read_file", result: expect.stringContaining("ok") as unknown },
        ],
      });
      expect(done.stdout + done.stderr + doctor.stderr).not.toContain("código privado");
      expect(observed()).toEqual(before);
      expect(history()).toEqual([...prior, next]);
      expect(pending()).toBeUndefined();
      expect(bodies).toHaveLength(previous + 3);
      for (const body of bodies.slice(previous)) {
        expect(body.messages[0]).toEqual(system);
        expect(body.tools.map((tool) => tool.function.name)).toEqual(["read_file"]);
        const users = body.messages.filter(({ role }) => role === "user");
        const current = users.at(-1)?.content;
        expect(current).toContain(next);
        expect(current).toContain("read-only");
        expect(
          users
            .map(({ content }) => content)
            .join("\n")
            .split(original),
        ).toHaveLength(2);
        expect(JSON.stringify(body).split("código privado")).toHaveLength(2);
        expect(JSON.stringify(body)).not.toContain(sha256);
        expect(JSON.stringify(body)).not.toContain(contract);
        expect(JSON.stringify(body)).not.toContain(row.pending);
        if (phase === "commit") {
          expect(users[0]?.content).toBe(original);
          expect(current).not.toContain(original);
          expect(current).toMatch(/already committed/iu);
        } else {
          expect(users).toHaveLength(1);
          expect(current).toContain(original);
          expect(current).toMatch(/original user request/iu);
        }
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
  75000,
);

const failed = {
  ...reply(),
  status: 400,
  body: Buffer.from('{"error":{"message":"interrompido"}}'),
};

type Route = "ollama" | "anthropic" | "codex";

async function chat(
  session?: string,
  input = "continue",
  options: {
    cancel?: { trigger?: () => void };
    verify?: boolean;
    route?: Route;
  } = {},
) {
  const { cancel, verify, route = "ollama" } = options;
  const env = { ...environment(), ANTHROPIC_API_KEY: "fixture" };
  const result = await runChat({
    input,
    cwd,
    environment: env,
    home,
    codexHome: env.CODEX_HOME,
    registerShutdownTrigger(handler) {
      if (cancel) cancel.trigger = handler;
      return () => {
        if (cancel) delete cancel.trigger;
      };
    },
    flags: new Map<string, string | true>([
      ...(route === "codex" ? [] : [["--provider", route] as const]),
      ...(verify ? [["--verify", contract] as const] : []),
      ["--model", "probe"],
      ["--json", true],
      ...(session ? [["--session", session] as const] : []),
    ]),
  });
  return { ...result, reply: JSON.parse(result.stdout) as unknown };
}

async function interrupt(verify = false, failure = failed) {
  const post = vi
    .spyOn(NativeChatHttpPort.prototype, "post")
    .mockResolvedValueOnce(reply(write))
    .mockResolvedValueOnce(failure)
    .mockResolvedValue(reply());
  const result = await chat(undefined, original, { verify });
  expect(result.code).toBe(1);
  expect(history()).toEqual([]);
  return { post, row: pending(), result };
}

it.each(["legado", "expirado"])("limita o recibo %s à conferência do arquivo", async (mode) => {
  const { post, row } = await interrupt();
  if (mode === "expirado") vi.spyOn(Date, "now").mockReturnValue(row.intent_expires_ms);
  else state((db) => db.exec("UPDATE chat_effects SET intent_json=NULL, intent_expires_ms=NULL"));
  const result = await chat(row.session_id);
  expect(result.reply).toMatchObject({
    delivery_status: "unverified",
    recovery: { status: "reconciled" },
  });
  const users = messages(post.mock.calls[2]?.[0].body ?? "").filter(({ role }) => role === "user");
  expect(users).toHaveLength(1);
  expect(users[0]?.content).not.toContain(original);
  expect(users[0]?.content).toMatch(/original user request is unavailable/iu);
  expect(history()).toEqual(["continue"]);
});

it("a mesma instrução no pedido atual não duplica o conteúdo", async () => {
  const { post, row } = await interrupt();
  const input = "Continue este pedido.\n" + original;
  expect((await chat(row.session_id, input)).code).toBe(0);
  const sent = messages(post.mock.calls[2]?.[0].body ?? "");
  expect(sent.at(-1)?.content?.split(original)).toHaveLength(2);
  expect(history()).toEqual([input]);
});

it("recusa escrita e não vaza o pedido citado em erro do provedor ou aviso persistido", async () => {
  const { post, row } = await interrupt();
  post.mockResolvedValueOnce({
    ...failed,
    body: Buffer.from(JSON.stringify({ error: { message: original } })),
  });
  const failure = await chat(row.session_id);
  expect(failure.code).toBe(1);
  expect(failure.reply).toMatchObject({
    input: "continue",
    completed: false,
    recovery: { status: "pending", id: row.pending },
  });
  expect(failure.stdout + failure.stderr).not.toContain("código privado");
  expect(
    JSON.stringify(state((db) => db.prepare("SELECT * FROM operator_notices").all())),
  ).not.toContain("código privado");
  expect(history()).toEqual([]);
  post.mockResolvedValueOnce(reply(call("write_file", { path: "outra", content })));
  expect((await chat(row.session_id)).reply).toMatchObject({
    error: "CHAT_EFFECT_READ_ONLY",
    recovery: { status: "pending", id: row.pending },
  });
  expect(existsSync(join(cwd, "outra"))).toBe(false);
  expect(post.mock.calls[3]?.[0].body.split("código privado")).toHaveLength(2);
  expect(history()).toEqual([]);
  expect(pending().intent_json).toBe(row.intent_json);
});

it("não revela erro remoto com fragmento do pedido se o cancelamento coincidir com a falha", async () => {
  const { post, row } = await interrupt();
  const cancel: { trigger?: () => void } = {};
  post.mockImplementationOnce(() => {
    cancel.trigger?.();
    return Promise.resolve({
      ...failed,
      body: Buffer.from(JSON.stringify({ error: { message: "eco de código privado…" } })),
    });
  });
  const failure = await chat(row.session_id, "continue", { cancel });
  expect(failure.code).toBe(1);
  expect(failure.stdout + failure.stderr).not.toContain("código privado");
  expect(failure.reply).toMatchObject({
    error: "CHAT_EFFECT_PROVIDER_FAILED (unknown, HTTP 400)",
    recovery: { status: "pending", id: row.pending },
  });
  expect(history()).toEqual([]);
});

it.each(["próxima chamada", "commit"])(
  "expiração antes de %s impede consumo da intenção",
  async (phase) => {
    const { post, row } = await interrupt();
    post.mockImplementationOnce(() => {
      vi.spyOn(Date, "now").mockReturnValue(row.intent_expires_ms);
      return Promise.resolve(phase === "commit" ? reply() : reply(read));
    });
    const denied = await chat(row.session_id);
    expect(denied.code).toBe(1);
    expect(denied.reply).toMatchObject({
      completed: false,
      api_calls: 1,
      recovery: { status: "pending", id: row.pending },
    });
    expect(denied.stdout + denied.stderr).not.toContain("código privado");
    expect(post).toHaveBeenCalledTimes(3);
    expect(pending().intent_json).toBe('{"version":1,"status":"expired"}');
    expect(history()).toEqual([]);
  },
);

it.each([false, true])(
  "um HTTP 400 após a reserva não injeta o pedido no aviso (expirado %s)",
  async (expired) => {
    const { post, row, result } = await interrupt(false, {
      ...failed,
      body: Buffer.from(JSON.stringify({ error: { message: original, code: "código privado" } })),
    });
    if (expired) vi.spyOn(Date, "now").mockReturnValue(row.intent_expires_ms);
    expect((await chat(row.session_id)).code).toBe(0);
    const raw = post.mock.calls[2]?.[0].body ?? "";
    expect(raw.split("código privado")).toHaveLength(expired ? 1 : 2);
    expect(messages(raw).at(-1)?.content?.split("END OPERATOR NOTICES")[0]).not.toContain(
      "código privado",
    );
    expect(
      JSON.stringify(state((db) => db.prepare("SELECT * FROM operator_notices").all())),
    ).not.toContain("código privado");
    expect(result.stderr).not.toContain("código privado");
    expect(result.reply).toMatchObject({
      input: original,
      error: "CHAT_EFFECT_PROVIDER_FAILED (unknown, HTTP 400)",
      api_calls: 2,
      usage_total: { input_tokens: 7, output_tokens: 2 },
      tool_calls: [{ name: "write_file" }],
      recovery: { status: "pending", id: row.pending },
    });
    expect(history()).toEqual(["continue"]);
  },
);

it("conserva ECONNREFUSED e route_fault sem transportar texto livre no erro e no aviso", async () => {
  const { post, row } = await interrupt();
  post.mockRejectedValueOnce(Object.assign(new Error(original), { code: "ECONNREFUSED" }));
  const result = await chat(row.session_id);
  expect(result.reply).toMatchObject({
    error: "CHAT_EFFECT_PROVIDER_FAILED (route_fault, ECONNREFUSED)",
    recovery: { status: "pending", id: row.pending },
  });
  expect(result.stdout + result.stderr).not.toContain("código privado");
  expect(
    state((db) => db.prepare("SELECT kind FROM operator_notices ORDER BY id").pluck().all()),
  ).toEqual(["unknown", "route_fault"]);
  expect((await chat(row.session_id)).code).toBe(0);
  expect(post.mock.calls[3]?.[0].body).toContain("[route_fault] turn failed (MODEL_CALL_FAILED)");
});

const unavailable = {
  ...failed,
  status: 503,
  headers: new Headers({ "retry-after-ms": "1" }),
};

function completed(route: Route) {
  const usage = { input_tokens: 7, output_tokens: 2 };
  if (route === "ollama") return reply();
  if (route === "anthropic")
    return {
      ...reply(),
      body: Buffer.from(
        JSON.stringify({
          stop_reason: "end_turn",
          content: [{ type: "text", text: "fim" }],
          usage,
        }),
      ),
    };
  const output = [{ type: "message", content: [{ type: "output_text", text: "fim" }] }];
  const event = { type: "response.completed", response: { status: "completed", output, usage } };
  return {
    ...reply(),
    headers: new Headers({ "content-type": "text/event-stream" }),
    body: Buffer.from("data: " + JSON.stringify(event) + "\n\n"),
  };
}

function subscription(onRefresh?: () => void) {
  enable(home);
  writeTokens(home, {
    accessToken: "fixture-old",
    refreshToken: "fixture-refresh",
    accountId: "fixture",
    expiresAt: Date.now() / 1000 + 60,
  });
  const renew = vi.fn((_url: string, _init: RequestInit) => {
    onRefresh?.();
    return Promise.resolve(
      Response.json({
        access_token: "fixture-new",
        refresh_token: "fixture-renewed",
        expires_in: 3600,
      }),
    );
  });
  vi.stubGlobal("fetch", renew);
  return renew;
}

function changeContract() {
  writeFileSync(join(cwd, contract), JSON.stringify({ artifact, sha256 }) + " ");
}

for (const route of ["ollama", "anthropic", "codex"] as const) {
  it.each(["vigente", "expirado", "outro contrato"])(
    route + " revalida antes de repetir HTTP 503 (%s)",
    async (mode) => {
      const { post, row } = await interrupt(true);
      const renew = route === "codex" ? subscription() : null;
      post
        .mockImplementationOnce(() => {
          if (mode === "expirado") vi.spyOn(Date, "now").mockReturnValue(row.intent_expires_ms);
          if (mode === "outro contrato") changeContract();
          return Promise.resolve(unavailable);
        })
        .mockResolvedValueOnce(completed(route));
      const result = await chat(row.session_id, "continue", { verify: true, route });
      const sent = post.mock.calls.slice(2);
      expect(sent).toHaveLength(mode === "vigente" ? 2 : 1);
      for (const [req] of sent) {
        expect(req.body.split("código privado")).toHaveLength(2);
        if (route === "codex") {
          expect(req.url).toMatch(/\/responses$/u);
          expect(req.headers.authorization).toBe("Bearer fixture-new");
          expect(JSON.parse(req.body) as unknown).toMatchObject({ stream: true });
        } else if (route === "anthropic") expect(req.url).toMatch(/\/v1\/messages$/u);
        else expect(req.url).toMatch(/\/chat\/completions$/u);
      }
      if (renew) {
        expect(renew).toHaveBeenCalledOnce();
        expect(JSON.stringify(renew.mock.calls)).not.toContain("código privado");
      }
      expect(result.stdout + result.stderr).not.toContain("código privado");
      if (mode === "vigente") {
        expect(result.code, result.stderr).toBe(0);
        expect(result.reply).toMatchObject({
          api_calls: 1,
          usage_total: { input_tokens: 7, output_tokens: 2 },
          recovery: { status: "reconciled" },
        });
        expect(history()).toEqual(["continue"]);
      } else {
        expect(result.code).toBe(1);
        expect(result.reply).toMatchObject({
          api_calls: 1,
          usage_total: null,
          completed: false,
          recovery: { status: "pending", id: row.pending },
          error:
            mode === "expirado" ? "CHAT_EFFECT_INTENT_INVALID" : "CHAT_VERIFY_RECOVERY_MISMATCH",
        });
        expect(history()).toEqual([]);
        expect(pending().pending).toBe(row.pending);
      }
    },
  );
}

it("troca de contrato durante a renovação de login barra o primeiro POST ao Responses", async () => {
  const { post, row } = await interrupt(true);
  const renew = subscription(changeContract);
  const result = await chat(row.session_id, "continue", { verify: true, route: "codex" });
  expect(renew).toHaveBeenCalledOnce();
  expect(post).toHaveBeenCalledTimes(2);
  expect(result.reply).toMatchObject({
    api_calls: 0,
    error: "CHAT_VERIFY_RECOVERY_MISMATCH",
    recovery: { status: "pending", id: row.pending },
  });
  expect(history()).toEqual([]);
});

it("bloqueio do retry mantém o custo e a leitura anterior sem enviar de novo", async () => {
  const { post, row } = await interrupt(true);
  post.mockResolvedValueOnce(reply(read)).mockImplementationOnce(() => {
    changeContract();
    return Promise.resolve(unavailable);
  });
  const result = await chat(row.session_id, "continue", { verify: true });
  expect(post).toHaveBeenCalledTimes(4);
  expect(result.reply).toMatchObject({
    api_calls: 2,
    usage_total: { input_tokens: 7, output_tokens: 2 },
    error: "CHAT_VERIFY_RECOVERY_MISMATCH",
    tool_calls: [{ name: "read_file" }],
    recovery: { status: "pending", id: row.pending },
  });
  expect(history()).toEqual([]);
});

it("mantém o código do prazo local sem confundi-lo com texto de um HTTP 400", async () => {
  const { post, row } = await interrupt();
  post.mockRejectedValueOnce(new Error("REQUEST_TIMEOUT"));
  const timeout = await chat(row.session_id);
  expect(timeout.reply).toMatchObject({
    error: "REQUEST_TIMEOUT",
    api_calls: 1,
    recovery: { status: "pending", id: row.pending },
  });
  post.mockResolvedValueOnce({
    ...failed,
    body: Buffer.from(JSON.stringify({ error: { message: "REQUEST_TIMEOUT", details: original } })),
  });
  const remote = await chat(row.session_id);
  expect(remote.reply).toMatchObject({ error: "CHAT_EFFECT_PROVIDER_FAILED (unknown, HTTP 400)" });
  expect(remote.stdout + remote.stderr).not.toContain("código privado");
  expect(history()).toEqual([]);
});

it("a retirada automática de stream_options não reenvia o pedido após troca de contrato", async () => {
  const { post, row } = await interrupt(true);
  post.mockImplementationOnce(() => {
    changeContract();
    return Promise.resolve({
      ...failed,
      body: Buffer.from(JSON.stringify({ error: { message: "stream_options: " + original } })),
    });
  });
  const env = environment();
  const result = await runChat({
    input: "continue",
    cwd,
    home,
    codexHome: env.CODEX_HOME,
    environment: env,
    flags: new Map<string, string | true>([
      ["--provider", "ollama"],
      ["--model", "probe"],
      ["--session", row.session_id],
      ["--verify", contract],
      ["--no-input", true],
    ]),
  });
  expect(post.mock.calls[2]?.[0].body).toContain("stream_options");
  expect(post).toHaveBeenCalledTimes(3);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("CHAT_VERIFY_RECOVERY_MISMATCH");
  expect(result.stdout + result.stderr).not.toContain("código privado");
  expect(pending().pending).toBe(row.pending);
  expect(history()).toEqual([]);
});
