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
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runChat } from "../src/commands/chat.js";
import { NativeChatHttpPort } from "../src/transports/index.js";

const entry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const task = "Leia fonte.txt e grave o valor em resultado.txt para a auditoria SIGILO-1366.";
const oldTask = "Registre o assunto antigo PASSADO-102.";
const artifact = "resultado.txt",
  contract = "contrato.json",
  source = "fonte.txt";
const data = "52";
const blocked = "CHAT_VERIFY_RESEND_REQUEST";
let root: string, home: string, cwd: string;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "lohra-contexto-")));
  home = join(root, "perfil");
  cwd = join(root, "projeto");
  mkdirSync(cwd);
  writeFileSync(join(cwd, source), data);
  writeFileSync(
    join(cwd, contract),
    JSON.stringify({ artifact, sha256: createHash("sha256").update(data).digest("hex") }),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});
function environment(url = "http://127.0.0.1:1") {
  return {
    PATH: process.env.PATH ?? "",
    SHELL: "/bin/sh",
    HOME: root,
    TMPDIR: root,
    LOHRA_HOME: home,
    CODEX_HOME: join(root, "codex"),
    LOHRA_NO_WIZARD: "1",
    LOHRA_PROVIDER_BASE_URL: url + "/v1",
    LOHRA_OLLAMA_CONNECT_URL: url + "/tags",
  };
}
function state<T>(f: (db: Database.Database) => T) {
  const db = new Database(join(home, "state.db"), { fileMustExist: true });
  try {
    return f(db);
  } finally {
    db.close();
  }
}
function snapshot() {
  return state((db) => ({
    history: db.prepare("SELECT role,content FROM messages WHERE active=1 ORDER BY id").all(),
    totals: db.prepare("SELECT input_tokens,output_tokens,api_call_count FROM sessions").get(),
    effects: db.prepare("SELECT pending,receipt FROM chat_effects WHERE pending IS NOT NULL").all(),
  }));
}
function response(call?: "read" | "write") {
  const tool =
    call === "write"
      ? { name: "write_file", arguments: JSON.stringify({ path: artifact, content: data }) }
      : { name: "read_file", arguments: JSON.stringify({ path: source }) };
  return {
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    body: Buffer.from(
      JSON.stringify({
        choices: [
          {
            finish_reason: call ? "tool_calls" : "stop",
            message: {
              role: "assistant",
              content: call ? null : "ok",
              ...(call
                ? { tool_calls: [{ id: "id-" + call, type: "function", function: tool }] }
                : {}),
            },
          },
        ],
        usage: { prompt_tokens: 8, completion_tokens: 2 },
      }),
    ),
  };
}
interface Answer {
  session_id: string;
  error: string | null;
  api_calls: number;
}
function cli(url: string, input: string, session?: string, verify = true) {
  const proc = spawn(
    process.execPath,
    [
      "--import",
      import.meta.resolve("tsx"),
      entry,
      "chat",
      "--no-input",
      "--json",
      "--provider",
      "ollama",
      "--model",
      "probe",
      ...(session ? ["--session", session] : []),
      ...(verify ? ["--verify", contract] : []),
      input,
    ],
    { cwd, env: environment(url), timeout: 15000 },
  );
  let stdout = "",
    stderr = "";
  proc.stdout.setEncoding("utf8").on("data", (s: string) => {
    stdout += s;
  });
  proc.stderr.setEncoding("utf8").on("data", (s: string) => {
    stderr += s;
  });
  const done = once(proc, "close").then(([code, signal]) => ({
    code: code as number | null,
    signal: signal as string | null,
    stdout,
    stderr,
  }));
  return { proc, done };
}

it.each([
  ["SIGKILL", false, "continue"],
  ["SIGINT", false, "Pode continuar."],
  ["SIGKILL", true, "Continue."],
  ["SIGINT", true, "  pode   CONTINUAR. "],
] as const)(
  "impede gravar sem o pedido depois de %s, diálogo prévio %s",
  async (signal, old, short) => {
    const bodies: string[] = [];
    let phase: "prior" | "read" | "answer" = old ? "prior" : "read";
    let notify!: () => void;
    const arrived = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const server = createServer((req, res) => {
      if (req.method !== "POST") {
        req.resume();
        res.end('{"models":[]}');
        return;
      }
      let body = "";
      req.setEncoding("utf8").on("data", (s: string) => {
        body += s;
      });
      req.on("end", () => {
        bodies.push(body);
        const tools = (JSON.parse(body) as { messages: { role: string }[] }).messages.filter(
          (x) => x.role === "tool",
        );
        if (phase === "read" && tools.length) {
          notify();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          response(
            phase === "read" ? "read" : phase === "answer" && !tools.length ? "write" : undefined,
          ).body,
        );
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("sem servidor");
      const url = "http://127.0.0.1:" + String(address.port);
      let session: string | undefined;
      if (old) {
        const seed = await cli(url, oldTask, undefined, false).done;
        expect(seed.code, seed.stderr).toBe(0);
        session = (JSON.parse(seed.stdout) as Answer).session_id;
      }
      phase = "read";
      const first = cli(url, task, session);
      try {
        await Promise.race([
          arrived,
          first.done.then((x) => {
            throw new Error("saída prematura " + x.stderr);
          }),
        ]);
        expect(bodies.at(-1)).toContain("SIGILO-1366");
        expect(bodies.at(-1)).toContain("read_file");
        expect(first.proc.kill(signal)).toBe(true);
        const exit = await first.done;
        if (signal === "SIGKILL") expect(exit.signal).toBe(signal);
        else expect(exit.code).not.toBe(0);
      } finally {
        if (first.proc.exitCode === null && first.proc.signalCode === null)
          first.proc.kill("SIGKILL");
      }
      session = state((db) => db.prepare("SELECT id FROM sessions").pluck().get()) as string;
      const before = snapshot();
      expect(before.effects).toEqual([]);
      expect(before.history).toHaveLength(old ? 2 : 0);
      expect(JSON.stringify(before)).not.toContain("SIGILO-1366");
      expect(existsSync(join(cwd, artifact))).toBe(false);
      expect(bodies).toHaveLength(old ? 3 : 2);
      const count = bodies.length;
      phase = "answer";
      // Este servidor sabe gravar os bytes corretos, mesmo sem receber a tarefa.
      for (const prompt of [short, "continue"]) {
        const next = await cli(url, prompt, session).done;
        expect(next.code, next.stderr).toBe(1);
        expect(JSON.parse(next.stdout)).toMatchObject({
          session_id: session,
          completed: false,
          error: blocked,
          delivery_status: "failed",
          api_calls: 0,
          tool_calls: [],
          usage_total: null,
        });
        expect(next.stdout + next.stderr).not.toMatch(
          /SIGILO-1366|PASSADO-102|fonte\.txt|resultado\.txt/u,
        );
        expect(next.stderr).toMatch(/resend.+request/iu);
        expect(bodies).toHaveLength(count);
        expect(snapshot()).toEqual(before);
        expect(existsSync(join(cwd, artifact))).toBe(false);
      }
      const retry = await cli(url, task, session).done;
      expect(retry.code, retry.stderr).toBe(0);
      expect(JSON.parse(retry.stdout)).toMatchObject({
        completed: true,
        delivery_status: "validated",
        api_calls: 2,
        error: null,
      });
      expect(bodies).toHaveLength(count + 2);
      for (const body of bodies.slice(count)) expect(body.split("SIGILO-1366")).toHaveLength(2);
      expect(readFileSync(join(cwd, source), "utf8")).toBe(data);
      expect(readFileSync(join(cwd, artifact), "utf8")).toBe(data);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    }
  },
  60000,
);

async function chat(input: string, session?: string, verify = true) {
  const env = environment();
  const result = await runChat({
    input,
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
    ]),
  });
  return { ...result, ...(JSON.parse(result.stdout) as Answer) };
}
function successfulProvider() {
  return vi.spyOn(NativeChatHttpPort.prototype, "post").mockResolvedValue(response());
}
function marker() {
  return state((db) => db.prepare("SELECT chat_request_id FROM sessions").pluck().get());
}
it("separa sessão nova e as frases exatas de um pedido novo", async () => {
  const post = successfulProvider();
  const a = await chat("continue");
  expect(a.error).toBe("CHAT_VERIFY_MISSING_WRITE");
  expect(post).toHaveBeenCalledOnce();
  expect((await chat("continue", a.session_id)).error).toBe(blocked);
  expect((await chat("Continue a soma de 18 e 34", a.session_id)).error).toBe(
    "CHAT_VERIFY_MISSING_WRITE",
  );
  expect(post).toHaveBeenCalledTimes(2);
});
it("admite a continuação de um diálogo confirmado e mantém a mensagem original", async () => {
  const post = successfulProvider();
  const seed = await chat(task, undefined, false);
  expect(seed.code).toBe(0);
  const id = marker();
  expect(id).toBeGreaterThan(0);
  post.mockResolvedValueOnce(response("write"));
  const done = await chat("Prossiga.", seed.session_id);
  expect(done.code).toBe(0);
  expect(post.mock.calls[1]?.[0].body).toContain("SIGILO-1366");
  expect(marker()).toBe(id);
});
it("conserva o pedido retido após faltar o insumo (#1196)", async () => {
  const post = successfulProvider().mockResolvedValueOnce(response("read"));
  rmSync(join(cwd, source));
  const first = await chat(task);
  expect(first.error).toBe("CHAT_VERIFY_MISSING_WRITE");
  expect(snapshot().history).toEqual([{ role: "user", content: task }]);
  writeFileSync(join(cwd, source), data);
  post.mockResolvedValueOnce(response("write"));
  expect((await chat("Pode continuar.", first.session_id)).code).toBe(0);
  expect(post.mock.calls[2]?.[0].body.split("SIGILO-1366")).toHaveLength(2);
});
it("migra histórico legado sem atestar um pedido vigente nem impedir o chat livre", async () => {
  const post = successfulProvider();
  const session = (await chat(oldTask, undefined, false)).session_id;
  const before = snapshot();
  state((db) => db.exec("ALTER TABLE sessions DROP COLUMN chat_request_id"));
  expect((await chat("continue", session)).error).toBe(blocked);
  expect(marker()).toBeNull();
  expect(snapshot()).toEqual(before);
  expect(post).toHaveBeenCalledOnce();
  expect((await chat("continue", session, false)).code).toBe(0);
  expect((await chat("continue", session)).error).toBe(blocked);
  expect(post).toHaveBeenCalledTimes(2);
});
it.each(["UPDATE chat_effects SET holder='outro'", "SELECT RAISE(IGNORE)"])(
  "não autoriza pelo histórico se a invalidação falhar (%s)",
  async (sql) => {
    const post = successfulProvider();
    const session = (await chat(oldTask, undefined, false)).session_id;
    const before = snapshot();
    state((db) =>
      db.exec(
        "CREATE TRIGGER invalida BEFORE UPDATE OF chat_request_id ON sessions WHEN NEW.chat_request_id IS NULL BEGIN " +
          sql +
          "; END;",
      ),
    );
    const next = await chat(task, session);
    expect(next.error).toMatch(/^CHAT_EFFECT_(FENCE_LOST|STATE_ERROR)$/u);
    expect(post).toHaveBeenCalledOnce();
    expect(snapshot()).toEqual(before);
  },
);
it("reverte marca e mensagem se a gravação da prova for omitida", async () => {
  successfulProvider();
  const session = (await chat(oldTask, undefined, false)).session_id;
  const before = snapshot();
  state((db) =>
    db.exec(
      "CREATE TRIGGER falha BEFORE UPDATE OF chat_request_id ON sessions WHEN NEW.chat_request_id IS NOT NULL BEGIN SELECT RAISE(IGNORE); END;",
    ),
  );
  const next = await chat(task, session);
  expect(next.error).toMatch(/^CHAT_EFFECT_(FENCE_LOST|STATE_ERROR)$/u);
  expect(snapshot()).toEqual(before);
  expect(marker()).toBeNull();
  expect((await chat("retome", session)).error).toBe(blocked);
});

it.each(["contrato", "diretório"])("não transfere a entrada retida para outro %s", async (kind) => {
  const post = successfulProvider();
  const first = await chat(task);
  expect(first.error).toBe("CHAT_VERIFY_MISSING_WRITE");
  const before = snapshot();
  const original = marker();
  const raw = readFileSync(join(cwd, contract), "utf8");
  if (kind === "contrato") {
    writeFileSync(join(cwd, contract), raw + " ");
  } else {
    cwd = join(root, "outra");
    mkdirSync(cwd);
    writeFileSync(join(cwd, contract), raw);
  }
  for (const text of ["continue", "retome"]) {
    const rejected = await chat(text, first.session_id);
    expect(rejected).toMatchObject({ error: blocked, code: 1, api_calls: 0 });
    expect(rejected.stdout + rejected.stderr).not.toContain("SIGILO-1366");
    expect(snapshot()).toEqual(before);
    expect(marker()).toBe(original);
  }
  expect(post).toHaveBeenCalledOnce();
  post.mockResolvedValueOnce(response("write"));
  expect((await chat(task, first.session_id)).code).toBe(0);
  expect(marker()).not.toBe(original);
});

it("recusa prova que perdeu a mensagem ativa e não usa o aviso como pedido", async () => {
  const post = successfulProvider();
  const first = await chat(task);
  expect(first.error).toBe("CHAT_VERIFY_MISSING_WRITE");
  state((db) => db.exec("UPDATE messages SET active=0"));
  const next = await chat("continuar", first.session_id);
  expect(next).toMatchObject({ error: blocked, code: 1, api_calls: 0 });
  expect(post).toHaveBeenCalledOnce();
});
