import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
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

import { runChat } from "../src/commands/chat.js";
import { runPendingEffects } from "../src/doctor/pending-effects.js";
import { ChatEffects } from "../src/state/chat-effects.js";
import { NativeChatHttpPort } from "../src/transports/index.js";

const request = "Escreva o relatório privado e releia antes da resposta.";
const artifact = "entrega.json";
const content = '{"total":1}\n';
const contract = "contrato-privado.json";
const rules =
  JSON.stringify(
    {
      artifact,
      args: { itens: [{ key: "valor-secreto" }] },
      checks: [{ op: "count", input: "itens", node: "result", field: "total" }],
    },
    null,
    2,
  ) + "\n";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
let base: string;
let cwd: string;
let home: string;
const file = () => join(cwd, artifact);

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "lohra-antes-")));
  cwd = join(base, "projeto");
  home = join(base, "perfil");
  mkdirSync(cwd);
  writeFileSync(join(cwd, contract), rules);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

function env(url = "http://127.0.0.1:1") {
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
interface Row {
  session_id: string;
  pending: string;
  receipt: string | null;
  intent_json: string | null;
  intent_expires_ms: number | null;
}
function row(): Row {
  const result = state((db) => db.prepare("SELECT * FROM chat_effects").get()) as Row | undefined;
  if (!result) throw new Error("faltou a reserva");
  return result;
}
function cleared() {
  expect(state((db) => db.prepare("SELECT * FROM chat_effects").all())).toEqual([]);
}
function history() {
  return state((db) => db.prepare("SELECT role, content FROM messages ORDER BY id").all());
}

function doctor(sessions: string[], profile?: string) {
  let stdout = "",
    stderr = "";
  const code = runPendingEffects(["--pending-effects", "--json"], {
    environment: { ...env(), ...(profile ? { LOHRA_PROFILE: profile } : {}) },
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  expect({ code, stderr, result: JSON.parse(stdout) as unknown }).toEqual({
    code: 0,
    stderr: "",
    result: {
      pending_effects: sessions.map((session_id) => ({ session_id, active: false })),
      truncated: false,
    },
  });
}

function call(name: string, args: object) {
  return {
    id: "id-" + name,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
}
const write = call("write_file", { path: artifact, content });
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
              content: calls.length ? "rascunho do modelo" : "fim",
              reasoning_content: "raciocínio particular",
              ...(calls.length ? { tool_calls: calls } : {}),
            },
          },
        ],
        usage: { prompt_tokens: 7, completion_tokens: 2 },
      }),
    ),
  };
}
const failed = { ...reply(), status: 400, body: Buffer.from('{"error":{"message":"falhou"}}') };

interface Answer {
  session_id: string;
  error: string | null;
  recovery?: { id?: string; status: string };
}
async function chat(session?: string, verify = true, input = request) {
  const result = await runChat({
    input,
    cwd,
    environment: env(),
    home,
    codexHome: env().CODEX_HOME,
    flags: new Map<string, string | true>([
      ["--provider", "ollama"],
      ["--model", "probe"],
      ["--json", true],
      ...(verify ? [["--verify", contract] as const] : []),
      ...(session ? [["--session", session] as const] : []),
    ]),
  });
  return { code: result.code, stderr: result.stderr, ...(JSON.parse(result.stdout) as Answer) };
}

function intent(verify: boolean) {
  const { session_id, pending, intent_json, intent_expires_ms, receipt } = row();
  const { dev, ino } = statSync(cwd, { bigint: true });
  expect(JSON.parse(intent_json ?? "null") as unknown).toEqual({
    version: 1,
    sessionId: session_id,
    pending,
    root: cwd,
    rootIdentity: sha([cwd, dev, ino].join("\0")),
    request,
    createdAtMs: Number(intent_expires_ms) - 86_400_000,
    contractDigest: verify ? sha(rules) : null,
    obligations: ["write_file"],
  });
  expect(receipt ?? "").not.toMatch(
    /relatório privado|valor-secreto|particular|rascunho|contrato-privado/u,
  );
}

// O processo usa a CLI e o filesystem reais. O preload só delimita a queda e
// conta gravações concluídas no próprio alvo (por caminho ou descritor aberto).
const preload = `
import fs from "node:fs";
import { resolve } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { ChatEffects } from "${new URL("../src/state/chat-effects.ts", import.meta.url).href}";
const stop = phase => {
  if (phase === process.env.STOP) process.kill(process.pid, "SIGKILL");
};
const target = resolve("${artifact}");
const write = fs.writeFileSync;
fs.writeFileSync = function(path, ...rest) {
  const result = write(path, ...rest);
  const match = typeof path === "number"
    ? fs.existsSync(target) && fs.fstatSync(path).ino === fs.statSync(target).ino
    : typeof path === "string" && resolve(path) === target;
  if (match) {
    fs.appendFileSync(process.env.TRACE, "x");
    stop("escrita");
  }
  return result;
};
syncBuiltinESMExports();
for (const name of ["reserve", "reserveWrite", "record", "commit"]) {
  const fn = ChatEffects.prototype[name];
  ChatEffects.prototype[name] = function(...args) {
    if (name.startsWith("reserve")) stop("antes");
    const result = fn.apply(this, args);
    stop(name.startsWith("reserve") ? "reserva" : name);
    return result;
  };
}
`;

function observed() {
  const trace = join(base, "escritas");
  const writes = existsSync(trace) ? readFileSync(trace, "utf8").length : 0;
  if (!existsSync(file())) return { writes };
  const { dev, ino, ctimeNs, mtimeNs } = statSync(file(), { bigint: true });
  return { writes, dev, ino, ctimeNs, mtimeNs, bytes: readFileSync(file(), "utf8") };
}

it.each([
  ["antes", false, 0],
  ["reserva", true, 0],
  ["escrita", false, 1],
  ["record", true, 1],
  ["commit", false, 1],
] as const)(
  "SIGKILL em %s deixa somente a prova adquirida e impede repetição",
  async (phase, verify, writes) => {
    const loader = join(base, "probe.mjs");
    writeFileSync(loader, preload);
    const bodies: string[] = [];
    let steps = [reply(write), reply()];
    const server = createServer((req, res) => {
      if (req.method !== "POST") {
        req.resume();
        res.end('{"models":[]}');
        return;
      }
      let body = "";
      req.setEncoding("utf8").on("data", (part: string) => {
        body += part;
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
      async function cli(input: string, stop: string, ...args: string[]) {
        const child = spawn(
          process.execPath,
          [
            "--import",
            import.meta.resolve("tsx"),
            "--import",
            loader,
            fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
            "chat",
            "--json",
            "--no-input",
            "--provider",
            "ollama",
            "--model",
            "probe",
            ...args,
            input,
          ],
          { cwd, env: { ...env(url), TRACE: join(base, "escritas"), STOP: stop }, timeout: 20000 },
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
      const flags = verify ? ["--verify", contract] : [];
      const first = await cli(request, phase, ...flags);
      expect(first, first.stderr).toMatchObject({ code: null, signal: "SIGKILL", stdout: "" });
      const initial = observed();
      expect(initial).toMatchObject({ writes, ...(writes ? { bytes: content } : {}) });
      expect(existsSync(file())).toBe(Boolean(writes));
      const current = row();
      const session = current.session_id;
      const confirmed = phase === "record" || phase === "commit";
      expect(Boolean(current.receipt)).toBe(confirmed);
      doctor(phase === "antes" ? [] : [session]);
      doctor([], "outro");
      if (phase === "antes") {
        expect(current).toMatchObject({
          pending: null,
          intent_json: null,
          intent_expires_ms: null,
        });
      } else if (phase === "commit") {
        expect(current).toMatchObject({
          intent_json: '{"version":1,"status":"committed"}',
          intent_expires_ms: null,
        });
      } else intent(verify);
      if (phase !== "commit") expect(history()).toEqual([]);
      const prior = bodies.length;
      steps = phase === "antes" ? [reply()] : [reply(write), reply()];
      const resumed = await cli("continue", "", "--session", session, ...flags);
      expect(resumed.stdout, resumed.stderr).toBeTruthy();
      const answer = JSON.parse(resumed.stdout) as Answer;
      if (phase === "reserva" || phase === "escrita") {
        expect(resumed.code).toBe(1);
        expect(answer).toMatchObject({
          error: "CHAT_EFFECT_UNCERTAIN",
          api_calls: 0,
          tool_calls: [],
          recovery: { status: "pending", id: current.pending },
        });
        expect(bodies).toHaveLength(prior);
        expect(resumed.stdout + resumed.stderr).not.toMatch(
          /relatório privado|valor-secreto|particular|rascunho/u,
        );
        expect(history()).toEqual([]);
        intent(verify);
        const ack = await cli(
          "resolvido",
          "",
          "--session",
          session,
          "--ack-effects",
          current.pending,
        );
        expect(ack.code, ack.stderr).toBe(0);
        expect(JSON.parse(ack.stdout) as unknown).toMatchObject({
          api_calls: 0,
          tool_calls: [],
          recovery: { status: "acknowledged" },
        });
        expect(bodies).toHaveLength(prior);
      } else if (phase === "antes") {
        expect(resumed.code, resumed.stderr).toBe(1);
        expect(answer).toMatchObject({
          error: "CHAT_EFFECT_RESEND_REQUEST",
          api_calls: 0,
          tool_calls: [],
        });
        expect(answer.recovery).toBeUndefined();
        expect(bodies).toHaveLength(prior);
        expect(history()).toEqual([]);
        expect(row()).toEqual(current);
        expect(observed()).toEqual(initial);
        const retry = await cli(request, "", "--session", session);
        expect(retry.code, retry.stderr).toBe(0);
        expect(JSON.parse(retry.stdout)).toMatchObject({
          error: null,
          api_calls: 1,
          tool_calls: [],
        });
        expect(bodies).toHaveLength(prior + 1);
        expect(
          history().filter((message) => (message as { role: string }).role === "user"),
        ).toEqual([{ role: "user", content: request }]);
      } else {
        expect(resumed.code, resumed.stderr).toBe(0);
        expect(answer.recovery).toEqual({ status: "reconciled" });
        expect(resumed.stdout).toContain("suppressed");
        const users = history().filter((message) => (message as { role: string }).role === "user");
        expect(users).toEqual(
          [...(phase === "commit" ? [request] : []), "continue"].map((content) => ({
            role: "user",
            content,
          })),
        );
      }
      expect(observed()).toEqual(initial);
      cleared();
      doctor([]);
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

function provider(...responses: ReturnType<typeof reply>[]) {
  const post = vi.spyOn(NativeChatHttpPort.prototype, "post");
  for (const response of responses) post.mockResolvedValueOnce(response);
  return post.mockResolvedValue(reply());
}

it("vincula os bytes aprovados, sem reabrir o contrato, nem salvar orientações ou proposta rejeitada", async () => {
  const post = provider(
    reply(call("read_file", { path: "nao-existe" })),
    reply(call("write_file", { path: artifact, content: "proposta recusada" })),
  );
  post
    .mockImplementationOnce(() => {
      writeFileSync(join(cwd, contract), rules + " ");
      return Promise.resolve(reply(write));
    })
    .mockResolvedValueOnce(failed);
  const first = await chat();
  expect(first).toMatchObject({
    code: 1,
    recovery: { status: "pending" },
    receipt: { attempts: 2, proof: "write_file" },
  });
  expect(history()).toEqual([]);
  intent(true);
  const original = observed();
  for (const verify of [true, false]) {
    const next = await chat(first.session_id, verify, "continue");
    expect(next).toMatchObject({
      code: 1,
      error: "CHAT_VERIFY_RECOVERY_MISMATCH",
      api_calls: 0,
      recovery: first.recovery,
    });
    expect(JSON.stringify(next)).not.toMatch(
      /relatório privado|valor-secreto|proposta recusada|particular|rascunho/u,
    );
    expect(post).toHaveBeenCalledTimes(4);
    intent(true);
  }
  const other = await chat(undefined, false, "outra");
  expect(other.code).toBe(0);
  expect(post.mock.calls.at(-1)?.[0].body).not.toContain(request);
  intent(true);
  writeFileSync(join(cwd, contract), rules);
  expect(await chat(first.session_id, true, "continue")).toMatchObject({
    code: 0,
    recovery: { status: "reconciled" },
  });
  expect(observed()).toEqual(original);
  cleared();
});

function replaceRoot() {
  renameSync(cwd, join(base, "anterior"));
  mkdirSync(cwd);
}
it("recusa outra raiz física mesmo no mesmo caminho e com recibo absoluto intacto", async () => {
  const target = join(base, "externo");
  const post = provider(reply(call("write_file", { path: target, content })), failed);
  const first = await chat(undefined, false);
  intent(false);
  replaceRoot();
  const next = await chat(first.session_id, false, "continue");
  expect(next).toMatchObject({ code: 1, api_calls: 0, recovery: first.recovery });
  expect(post).toHaveBeenCalledTimes(2);
  expect(readFileSync(target, "utf8")).toBe(content);
  expect(history()).toEqual([]);
});

it("não aplica um contrato novo a uma intenção sem contrato", async () => {
  const post = provider(reply(write), failed);
  const first = await chat(undefined, false);
  expect(await chat(first.session_id, true, "continue")).toMatchObject({
    code: 1,
    error: "CHAT_VERIFY_RECOVERY_MISMATCH",
    api_calls: 0,
    recovery: first.recovery,
  });
  expect(post).toHaveBeenCalledTimes(2);
  intent(false);
});

it("impede o despacho para uma raiz substituída durante a inferência", async () => {
  provider().mockImplementationOnce(() => {
    replaceRoot();
    return Promise.resolve(reply(write));
  });
  expect(await chat()).toMatchObject({ code: 1, completed: false, tool_calls: [] });
  expect(existsSync(file())).toBe(false);
  expect(history()).toEqual([]);
});

it.each([
  [
    "erro SQL",
    "CREATE TRIGGER falha BEFORE UPDATE OF intent_json ON chat_effects WHEN NEW.intent_json IS NOT NULL BEGIN SELECT RAISE(ABORT,NEW.intent_json); END",
    "CHAT_EFFECT_STATE_ERROR",
  ],
  ["perda de posse", "UPDATE chat_effects SET holder='outro'", "CHAT_EFFECT_FENCE_LOST"],
])("impede o despacho por %s sem vazar a intenção", async (_label, sql, error) => {
  provider().mockImplementationOnce(() => {
    state((db) => db.exec(sql));
    return Promise.resolve(reply(write));
  });
  const result = await chat();
  expect(result).toMatchObject({ code: 1, error, api_calls: 1, tool_calls: [] });
  expect(result.stderr).not.toMatch(/relatório privado|valor-secreto|contractDigest/u);
  expect(result.recovery).toBeUndefined();
  expect(history()).toEqual([]);
  expect(existsSync(file())).toBe(false);
});

it("confere a posse após a transação e antes de chamar a ferramenta", async () => {
  const reserve = vi.spyOn(ChatEffects.prototype, "reserveWrite");
  reserve.mockImplementationOnce(function (this: ChatEffects, id, request) {
    reserve.mockRestore();
    this.reserveWrite(id, request);
    state((db) => db.exec("UPDATE chat_effects SET holder='novo'"));
  });
  provider(reply(write));
  expect(await chat(undefined, false)).toMatchObject({ code: 1, error: "CHAT_EFFECT_FENCE_LOST" });
  expect(existsSync(file())).toBe(false);
  expect(history()).toEqual([]);
  intent(false);
});

it("recusa pedido inválido em vez de despachar pelo caminho opaco", async () => {
  provider(reply(write));
  expect(await chat(undefined, false, "á".repeat(8193))).toMatchObject({
    code: 1,
    error: "CHAT_EFFECT_INTENT_INVALID",
  });
  expect(existsSync(file())).toBe(false);
  cleared();
});

it("reverte o histórico sem expor a intenção se um gatilho a incluir no erro de commit", async () => {
  const post = provider(reply(write), failed);
  const first = await chat();
  state((db) =>
    db.exec(`CREATE TRIGGER falha BEFORE INSERT ON messages BEGIN
    SELECT RAISE(ABORT,(SELECT intent_json FROM chat_effects)); END;`),
  );
  const next = await chat(first.session_id, true, "continue");
  expect(next).toMatchObject({
    code: 1,
    error: "CHAT_EFFECT_STATE_ERROR",
    recovery: first.recovery,
  });
  expect(JSON.stringify(next)).not.toMatch(/relatório privado|contractDigest|valor-secreto/u);
  expect(post).toHaveBeenCalledTimes(3);
  intent(true);
  expect(history()).toEqual([]);
});

it.each(["expirada", "legada"])(
  "mantém apenas a conferência pelo recibo na sessão %s",
  async (mode) => {
    const post = provider(reply(write), failed);
    const first = await chat(undefined, false);
    intent(false);
    const before = observed();
    if (mode === "expirada") {
      vi.spyOn(Date, "now").mockReturnValue(Number(row().intent_expires_ms));
    } else {
      state((db) => db.exec("UPDATE chat_effects SET intent_json=NULL,intent_expires_ms=NULL"));
    }
    post.mockResolvedValueOnce(reply(call("write_file", { path: "outro", content })));
    expect(await chat(first.session_id, false, "continue")).toMatchObject({
      code: 1,
      error: "CHAT_EFFECT_READ_ONLY",
      recovery: first.recovery,
    });
    expect(row()).toMatchObject({
      intent_json: mode === "expirada" ? '{"version":1,"status":"expired"}' : null,
      intent_expires_ms: null,
    });
    expect(post.mock.calls.at(-1)?.[0].body).not.toContain(request);
    expect(existsSync(join(cwd, "outro"))).toBe(false);
    expect(await chat(first.session_id, false, "continue")).toMatchObject({
      code: 0,
      delivery_status: "unverified",
      recovery: { status: "reconciled" },
    });
    expect(observed()).toEqual(before);
    cleared();
  },
);

it.each([true, false])(
  "outra reserva invalida a associação de escrita única (opaca primeiro %s)",
  async (opaqueFirst) => {
    const opaque = call("terminal", { command: "true", cwd });
    const post = provider(
      ...(opaqueFirst ? [reply(opaque), reply(write)] : [reply(write), reply(opaque)]),
      failed,
    );
    const first = await chat(undefined, false);
    expect(first).toMatchObject({ code: 1, recovery: { status: "pending" } });
    expect(row()).toMatchObject({ receipt: null, intent_json: null, intent_expires_ms: null });
    expect(await chat(first.session_id, false, "continue")).toMatchObject({
      code: 1,
      error: "CHAT_EFFECT_UNCERTAIN",
      api_calls: 0,
      recovery: first.recovery,
    });
    expect(post).toHaveBeenCalledTimes(3);
    expect(history()).toEqual([]);
  },
);
