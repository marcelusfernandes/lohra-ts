import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runChat } from "../src/commands/chat.js";
import { NoticesRepository } from "../src/state/index.js";
import { NativeChatHttpPort } from "../src/transports/index.js";
import { WorkflowService } from "../src/workflow/index.js";

const task = "Conte os itens de issues.json. Grave total em entrega.json. Preserve a fonte.";
const more = "Pode continuar.";
const source = "issues.json";
const artifact = "entrega.json";
const data = '[{"id":42}]';
const content = '{"total":1}';
const name = "contrato-privado.json";
const secret = "campo-privado";
const calculation = {
  artifact,
  args: { itens: [{ id: secret }] },
  checks: [{ op: "count", input: "itens", node: "result", field: "total" }],
};
const sha256 = createHash("sha256").update(content).digest("hex");
let cwd: string;
let cancel: (() => void) | undefined;
const path = (file: string) => join(cwd, file);
const spec = (rules: object) => {
  writeFileSync(path(name), JSON.stringify(rules));
};
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "lohra-retomada-pedido-"));
  spec(calculation);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(cwd, { recursive: true, force: true });
});

function environment(url = "http://127.0.0.1:1") {
  return {
    HOME: cwd,
    PATH: process.env.PATH ?? "",
    SHELL: "/bin/sh",
    TMPDIR: cwd,
    LOHRA_HOME: path(".lohra"),
    CODEX_HOME: path(".codex"),
    LOHRA_NO_WIZARD: "1",
    LOHRA_PROVIDER_BASE_URL: url + "/v1",
    LOHRA_OLLAMA_CONNECT_URL: url + "/tags",
  };
}

function state<T>(read: (db: Database.Database) => T): T {
  const db = new Database(join(environment().LOHRA_HOME, "state.db"));
  try {
    return read(db);
  } finally {
    db.close();
  }
}
function history(session: string) {
  return state((db) => ({
    counts: db
      .prepare("SELECT message_count, tool_call_count FROM sessions WHERE id=?")
      .get(session),
    messages: db
      .prepare(
        "SELECT role,content,tool_calls,reasoning,reasoning_details FROM messages WHERE session_id=? ORDER BY id",
      )
      .all(session),
    pending: db
      .prepare("SELECT message FROM operator_notices WHERE scope=? AND acked_at IS NULL")
      .pluck()
      .all("session:" + session),
  }));
}

function call(name: string, args: object) {
  return {
    id: "call-" + name,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
}
const read = call("read_file", { path: source });
const write = call("write_file", { path: artifact, content });
function reply(value: string | ReturnType<typeof call> | null, finish?: string) {
  const tool = typeof value === "object" && value !== null;
  return {
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    body: Buffer.from(
      JSON.stringify({
        choices: [
          {
            finish_reason: finish ?? (tool ? "tool_calls" : "stop"),
            message: {
              role: "assistant",
              ...(tool ? { content: null, tool_calls: [value] } : { content: value }),
              reasoning_content: "raciocínio privado",
            },
          },
        ],
        usage: { prompt_tokens: 9, completion_tokens: 2 },
      }),
    ),
  };
}
const failed = { ...reply(null), status: 400, body: Buffer.from('{"error":{"message":"falhou"}}') };
function provider(...steps: ReturnType<typeof reply>[]) {
  const post = vi.spyOn(NativeChatHttpPort.prototype, "post");
  for (const step of steps) post.mockResolvedValueOnce(step);
  return post.mockResolvedValue(reply("fim"));
}
interface Result {
  session_id: string;
  error: string | null;
  recovery?: { status: string };
}
async function chat(input = task, session?: string, verify = true) {
  const env = environment();
  const result = await runChat({
    input,
    cwd,
    environment: env,
    home: env.LOHRA_HOME,
    codexHome: env.CODEX_HOME,
    flags: new Map<string, string | true>([
      ["--provider", "ollama"],
      ["--model", "probe"],
      ["--json", true],
      ...(verify ? [["--verify", name] as const] : []),
      ...(session ? [["--session", session] as const] : []),
    ]),
    registerShutdownTrigger(handler) {
      cancel = handler;
      return () => {
        cancel = undefined;
      };
    },
  });
  return { code: result.code, stderr: result.stderr, ...(JSON.parse(result.stdout) as Result) };
}
function messages(raw: string) {
  return (JSON.parse(raw) as { messages: { role: string; content: string }[] }).messages;
}

it("retoma o pedido uma vez entre processos, só na própria sessão e sem a resposta recusada", async () => {
  const mock = provider(reply("contexto anterior"));
  const { session_id: session } = await chat("início", undefined, false);
  const system = messages(mock.mock.calls[0]?.[0].body ?? "")[0];
  state((db) =>
    new NoticesRepository(db).append("session:" + session, {
      kind: "unknown",
      message: "aviso pendente",
    }),
  );
  const steps = [reply(read), reply("resposta descartada"), reply(read), reply(write), reply("ok")];
  const bodies: string[] = [];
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
      res.end((steps.shift() ?? failed).body);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("endereço ausente");
    const env = environment("http://127.0.0.1:" + String(address.port));
    async function cli(input: string) {
      const proc = spawn(
        process.execPath,
        [
          "--import",
          import.meta.resolve("tsx"),
          fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
          "chat",
          "--provider",
          "ollama",
          "--model",
          "probe",
          "--no-input",
          "--json",
          "--session",
          session,
          "--verify",
          name,
          input,
        ],
        { cwd, env, timeout: 20000 },
      );
      let stdout = "",
        stderr = "";
      proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      const code = (await once(proc, "close"))[0] as number | null;
      expect(stdout, stderr).toBeTruthy();
      return { code, stderr, ...(JSON.parse(stdout) as Result) };
    }
    const first = await cli(task);
    expect(first).toMatchObject({
      code: 1,
      session_id: session,
      error: "CHAT_VERIFY_MISSING_WRITE",
      completed: false,
      output: null,
      reasoning: null,
      delivery_status: "failed",
      receipt: { mode: "checks", checks: 1, attempts: 0, proof: null },
      api_calls: 2,
      usage_total: { input_tokens: 18, output_tokens: 4 },
      tool_calls: [{ name: "read_file" }],
      delivery_signals: { tool_results: 1, failed_results: 1, tool_errors: 1, unassessed: 0 },
    });
    expect(first.stderr).toContain("CHAT_VERIFY_MISSING_WRITE");
    expect(first.recovery).toBeUndefined();
    expect(existsSync(path(artifact))).toBe(false);
    const interrupted = history(session);
    expect(interrupted.pending).toContain("aviso pendente");
    expect(interrupted.counts).toEqual({ message_count: 3, tool_call_count: 0 });
    expect(interrupted.messages.slice(2)).toEqual([
      { role: "user", content: task, tool_calls: null, reasoning: null, reasoning_details: null },
    ]);
    expect((await chat("outra sessão", undefined, false)).code).toBe(0);
    expect(mock.mock.calls.at(-1)?.[0].body).not.toContain(task);
    writeFileSync(path(source), data);
    const done = await cli(more);
    expect(done).toMatchObject({
      code: 0,
      completed: true,
      error: null,
      delivery_status: "validated",
      receipt: { mode: "checks", attempts: 1, proof: "write_file" },
      tool_calls: [{ name: "read_file" }, { name: "write_file" }],
      api_calls: 3,
      usage_total: { input_tokens: 27, output_tokens: 6 },
    });
    expect(bodies).toHaveLength(5);
    for (const raw of bodies) {
      const sent = messages(raw);
      expect(sent[0]).toEqual(system);
      expect(raw).not.toContain(secret);
      expect(raw).not.toContain(name);
      expect(raw.split(task)).toHaveLength(2);
      expect(sent.at(3)?.content).toContain(task);
    }
    const resumed = messages(bodies[2] ?? "");
    expect(resumed).toEqual([
      system,
      { role: "user", content: "início" },
      { role: "assistant", content: "contexto anterior" },
      { role: "user", content: task },
      { role: "user", content: resumed.at(-1)?.content },
    ]);
    expect(resumed.at(-1)?.content).toContain(more);
    expect(resumed.at(-1)?.content).toContain("aviso pendente");
    expect(resumed.at(-1)?.content).toContain("write_file");
    expect(bodies[2]).not.toMatch(/resposta descartada|raciocínio privado|call-read_file/u);
    const final = history(session);
    expect(final.pending).toEqual([]);
    expect(final.counts).toEqual({ message_count: 9, tool_call_count: 2 });
    expect(final.messages.slice(2, 4)).toMatchObject([{ content: task }, { content: more }]);
    expect(readFileSync(path(artifact), "utf8")).toBe(content);
    expect(readFileSync(path(source), "utf8")).toBe(data);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  }
}, 50000);

it("orienta os turnos de arquivo sem interpolar o contrato nem alterar o prompt congelado", async () => {
  const post = provider();
  const initial = await chat("pedido");
  expect(initial.error).toBe("CHAT_VERIFY_MISSING_WRITE");
  const session = initial.session_id;
  expect(history(session).messages).toMatchObject([{ role: "user", content: "pedido" }]);
  spec({ artifact, sha256 });
  const digest = await chat("pedido");
  expect(digest.error).toBe("CHAT_VERIFY_MISSING_WRITE");
  const first = messages(post.mock.calls[0]?.[0].body ?? "");
  const second = messages(post.mock.calls[1]?.[0].body ?? "");
  const advice = first.at(-1)?.content;
  expect(advice).toBe(second.at(-1)?.content);
  expect(advice).toMatch(/write_file/u);
  expect(advice).toMatch(/separat/iu);
  expect(advice).toMatch(/terminal/iu);
  expect(advice).toMatch(/read/iu);
  expect(advice).toMatch(/correct/iu);
  for (const sent of [first, second]) {
    for (const privateValue of [name, secret, "itens", artifact, sha256]) {
      expect(JSON.stringify(sent)).not.toContain(privateValue);
    }
  }
  expect((await chat("normal", session, false)).code).toBe(0);
  const plain = messages(post.mock.calls[2]?.[0].body ?? "");
  expect(plain[0]).toEqual(first[0]);
  expect(plain[0]?.content).not.toContain(advice);
  expect(plain.at(-1)?.content).not.toContain("write_file");
  expect(plain[1]).toEqual({ role: "user", content: "pedido" });
});

it("orienta o teste literal sem enviar o contrato de comando ou persistir o aviso", async () => {
  const post = provider();
  const control = "controle-privado.mjs";
  const argument = "opcao-privada";
  const command = `node ${control} --${argument}`;
  const input = "Confira a entrega.\nPreserve  estes espaços.";
  writeFileSync(path(control), "teste");
  spec({ command, controls: [control], artifacts: [artifact] });

  const result = await chat(input);
  expect(result).toMatchObject({ code: 1, error: "CHAT_VERIFY_MISSING_COMMAND" });
  expect(history(result.session_id).messages).toEqual([]);
  const wire = post.mock.calls[0]?.[0].body ?? "";
  const [system, user] = messages(wire);
  const [received, advice] = user?.content.split("\n\n") ?? [];
  expect(user?.role).toBe("user");
  expect(received).toBe(input);
  expect(advice).toContain("exact acceptance test command in the operator's request");
  expect(advice).toContain("ask the operator for it");
  expect(advice).not.toMatch(/file verification|read_file|write_file/u);
  for (const privateValue of [name, command, control, argument, artifact]) {
    expect(wire).not.toContain(privateValue);
  }
  expect(system?.role).toBe("system");
  expect(system?.content).not.toContain(advice);

  expect((await chat("normal", result.session_id, false)).code).toBe(0);
  expect(post).toHaveBeenCalledTimes(2);
  const resumed = messages(post.mock.calls[1]?.[0].body ?? "");
  expect(resumed).toHaveLength(2);
  expect(resumed[0]).toEqual(system);
  expect(resumed[1]?.role).toBe("user");
  expect(resumed[1]?.content).toMatch(/^normal\n\nOPERATOR NOTICES/u);
  expect(resumed[1]?.content).toContain("CHAT_VERIFY_MISSING_COMMAND");
  expect(resumed[1]?.content).not.toContain(advice);
  expect(history(result.session_id).messages).toMatchObject([
    { role: "user", content: "normal" },
    { role: "assistant", content: "fim" },
  ]);
});

it("não orienta escrita durante reconciliação nem duplica o pedido bem-sucedido", async () => {
  const post = provider(reply(write), failed);
  const first = await chat();
  expect(first.recovery?.status).toBe("pending");
  expect(history(first.session_id).messages).toEqual([]);
  const next = await chat(more, first.session_id);
  expect(next).toMatchObject({ code: 0, recovery: { status: "reconciled" } });
  const sent = messages(post.mock.calls[2]?.[0].body ?? "");
  expect(sent.at(-1)?.content).toContain("read-only");
  // O aviso da falha anterior cita a ferramenta que já retornou.
  expect(sent.at(-1)?.content.split("END OPERATOR NOTICES").at(-1)).not.toContain("write_file");
  expect(history(first.session_id).messages).toMatchObject([{ content: more }, { content: "fim" }]);
});

it.each([
  ["recusa do provedor", reply("bloqueado", "content_filter")],
  ["recusa com leitura no mesmo lote", reply(read, "content_filter")],
  ["resposta vazia", reply(null)],
  ["falha do provedor", failed],
  ["lote incompleto", reply(null, "tool_calls")],
  ["proposta rejeitada", reply(call("write_file", { path: artifact, content: "{}" }))],
])("não conserva o pedido em caso de %s", async (_scenario, response) => {
  provider(reply(read), response);
  const result = await chat();
  expect(result.code).toBe(1);
  expect(history(result.session_id).messages).toEqual([]);
});

it("corte já registrado pelo runtime não ganha outra mensagem", async () => {
  provider(reply(read), reply("corte", "length"));
  const result = await chat();
  expect(result.error).toContain("length");
  expect(history(result.session_id).counts).toEqual({ message_count: 4, tool_call_count: 1 });
});

it("efeito opaco, mesmo sem proposta, fica pendente sem salvar o pedido", async () => {
  provider(reply(call("terminal", { cwd, command: "echo feito > marcador" })));
  const result = await chat();
  expect(result).toMatchObject({
    code: 1,
    error: "CHAT_VERIFY_MISSING_WRITE",
    recovery: { status: "pending" },
  });
  expect(history(result.session_id).messages).toEqual([]);
});

it.each(["resposta", "encerramento"])("respeita o cancelamento durante %s", async (phase) => {
  const post = provider(reply(read));
  if (phase === "resposta") {
    post.mockImplementationOnce(() => {
      cancel?.();
      return Promise.resolve(reply("fim"));
    });
  } else {
    const shutdown = vi.spyOn(WorkflowService.prototype, "shutdown");
    shutdown.mockImplementationOnce(async function (this: WorkflowService) {
      cancel?.();
      shutdown.mockRestore();
      await this.shutdown();
    });
  }
  const result = await chat();
  expect(result).toMatchObject({ code: 1, error: "conversation cancelled", api_calls: 2 });
  expect(history(result.session_id).messages).toEqual([]);
});

it.each([
  ["perde a posse", "UPDATE chat_effects SET holder='outro'", "CHAT_EFFECT_FENCE_LOST"],
  [
    "falha ao gravar",
    "CREATE TRIGGER bloquear BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT,'bloqueado'); END",
    "CHAT_EFFECT_STATE_ERROR",
  ],
])("falha explicitamente e preserva medições quando %s", async (_case, sql, reason) => {
  provider(reply(read)).mockImplementationOnce(() => {
    state((db) => db.exec(sql));
    return Promise.resolve(reply("fim"));
  });
  const result = await chat();
  expect(result).toMatchObject({
    code: 1,
    error: reason,
    delivery_status: "failed",
    completed: false,
    receipt: { mode: "checks", attempts: 0, proof: null },
    api_calls: 2,
    usage_total: { input_tokens: 18, output_tokens: 4 },
    tool_calls: [{ name: "read_file" }],
    delivery_signals: { failed_results: 1 },
  });
  expect(result.stderr).toContain(reason);
  expect(history(result.session_id).messages).toEqual([]);
});
