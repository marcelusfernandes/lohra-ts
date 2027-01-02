import { spawn } from "node:child_process";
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
import { runChat } from "../src/commands/chat.js";
import { usage } from "../src/pricing/usage.js";
import { openStateForEnvironment, SessionRepository } from "../src/state/index.js";
import { ChatEffects } from "../src/state/chat-effects.js";
import { NativeChatHttpPort } from "../src/transports/index.js";
import { childIdentity, sealReceipt } from "../src/workflow/delivery-receipts.js";
import { digest } from "../src/workflow/resume-identity-json.js";
import { validateSpec } from "../src/workflow/schema.js";
import { isValidationError } from "../src/workflow/types.js";
import { call, privateText, respond, toolOutput } from "./fixtures/lohra-watch/modelo.js";

const entry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const blocked = "CHAT_EFFECT_RESEND_REQUEST";
const task = "Leia fonte.txt e grave o número em entrega.txt. Identificador do pedido LAB-1390.";
const artifact = "entrega.txt";
const data = "52\n";
let root: string, home: string, cwd: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "lohra-pedido-")));
  home = join(root, "perfil");
  cwd = join(root, "projeto");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "fonte.txt"), data);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function environment(url = "http://127.0.0.1:1", watch = false) {
  return {
    PATH: process.env.PATH ?? "",
    SHELL: "/bin/sh",
    HOME: root,
    TMPDIR: root,
    LOHRA_HOME: home,
    CODEX_HOME: join(root, "codex"),
    LOHRA_NO_WIZARD: "1",
    LOHRA_WATCH: watch ? "1" : "0",
    LOHRA_PROVIDER_BASE_URL: url + "/v1",
    LOHRA_OLLAMA_CONNECT_URL: url + "/tags",
  };
}

function inspect<T>(read: (db: Database.Database) => T) {
  const db = new Database(join(home, "state.db"), { readonly: true, fileMustExist: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function snapshot() {
  return inspect((db) => ({
    session: db
      .prepare(
        `SELECT id, message_count, tool_call_count, chat_request_id, chat_request_scope,
       api_call_count, input_tokens, output_tokens FROM sessions`,
      )
      .all(),
    messages: db.prepare("SELECT id, role, content, active FROM messages ORDER BY id").all(),
    effects: db.prepare("SELECT * FROM chat_effects").all(),
  }));
}

function sessionId() {
  const id = inspect((db) => db.prepare("SELECT id FROM sessions").pluck().get());
  if (typeof id !== "string") throw new Error("sessão de teste ausente");
  return id;
}

function cli(
  url: string,
  input: string,
  watch: boolean,
  session?: string,
  workflowFlags?: readonly string[],
) {
  const processHandle = spawn(
    process.execPath,
    [
      "--import",
      import.meta.resolve("tsx"),
      entry,
      "chat",
      "--no-input",
      "--json",
      ...(workflowFlags === undefined
        ? ["--provider", "ollama", "--model", "probe"]
        : ["--provider", "openrouter", ...workflowFlags]),
      ...(session === undefined ? [] : ["--session", session]),
      input,
    ],
    {
      cwd,
      env: {
        ...environment(url, watch),
        ...(workflowFlags === undefined ? {} : { OPENROUTER_API_KEY: "TESTE_LOCAL" }),
      },
      timeout: 15000,
    },
  );
  let stdout = "",
    stderr = "";
  processHandle.stdout.setEncoding("utf8").on("data", (text: string) => {
    stdout += text;
  });
  processHandle.stderr.setEncoding("utf8").on("data", (text: string) => {
    stderr += text;
  });
  const done = once(processHandle, "close").then(([code, signal]) => ({
    code: code as number | null,
    signal: signal as string | null,
    stdout,
    stderr,
  }));
  return { processHandle, done };
}

function response(tool?: { name: string; arguments: Record<string, unknown> }) {
  return {
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    body: Buffer.from(
      JSON.stringify({
        choices: [
          {
            finish_reason: tool ? "tool_calls" : "stop",
            message: {
              role: "assistant",
              content: tool ? null : "ok",
              ...(tool
                ? {
                    tool_calls: [
                      {
                        id: "tool-" + tool.name,
                        type: "function",
                        function: { name: tool.name, arguments: JSON.stringify(tool.arguments) },
                      },
                    ],
                  }
                : {}),
            },
          },
        ],
        usage: { prompt_tokens: 8, completion_tokens: 2 },
      }),
    ),
  };
}

it.each([
  ["SIGINT", true],
  ["SIGINT", false],
  ["SIGKILL", true],
  ["SIGKILL", false],
] as const)(
  "barra continuação após %s antes da primeira resposta (observação %s), reenvia e preserva posse",
  async (signal, watch) => {
    const requests: string[] = [];
    let phase: "first" | "resume" | "hold" = "first";
    let received!: () => void;
    let arrived = new Promise<void>((resolve) => {
      received = resolve;
    });
    let release: (() => void) | undefined;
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
        requests.push(body);
        const reply = (tool?: { name: string; arguments: Record<string, unknown> }) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(response(tool).body);
        };
        if (phase === "first") {
          received();
          return;
        }
        if (phase === "hold") {
          release = () => {
            reply();
          };
          received();
          return;
        }
        const messages = (JSON.parse(body) as { messages: { role: string }[] }).messages;
        const tools = messages.filter((message) => message.role === "tool").length;
        if (tools === 0) reply({ name: "read_file", arguments: { path: "fonte.txt" } });
        else if (tools === 1)
          reply({ name: "write_file", arguments: { path: artifact, content: data } });
        else reply();
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("sem porta de teste");
    const url = "http://127.0.0.1:" + String(address.port);
    const work: ReturnType<typeof cli>[] = [];
    try {
      const original = cli(url, task, watch);
      work.push(original);
      await Promise.race([
        arrived,
        original.done.then((exit) => {
          throw new Error("saída prematura " + exit.stderr);
        }),
      ]);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain("LAB-1390");
      expect(original.processHandle.kill(signal)).toBe(true);
      const exit = await original.done;
      if (signal === "SIGKILL") expect(exit.signal).toBe(signal);
      else expect(exit.code).not.toBe(0);

      const session = sessionId();
      const before = snapshot();
      expect(before.messages).toEqual([]);
      expect(before.session).toEqual([
        expect.objectContaining({
          id: session,
          message_count: 0,
          tool_call_count: 0,
          chat_request_id: null,
        }),
      ]);
      expect(
        before.effects.every((effect) => (effect as { pending: unknown }).pending === null),
      ).toBe(true);
      expect(existsSync(join(cwd, artifact))).toBe(false);

      phase = "resume";
      const short = cli(url, "Pode continuar.", watch, session);
      work.push(short);
      const stopped = await short.done;
      expect(stopped.code, stopped.stderr).toBe(1);
      expect(JSON.parse(stopped.stdout)).toMatchObject({
        session_id: session,
        completed: false,
        error: blocked,
        delivery_status: "failed",
        api_calls: 0,
        tool_calls: [],
        usage_total: null,
      });
      expect(stopped.stderr).toMatch(/resend.+request/iu);
      expect(requests).toHaveLength(1);
      expect(snapshot()).toEqual(before);
      expect(existsSync(join(cwd, artifact))).toBe(false);

      const resend = cli(url, task, watch, session);
      work.push(resend);
      const completed = await resend.done;
      expect(completed.code, completed.stderr).toBe(0);
      expect(JSON.parse(completed.stdout)).toMatchObject({
        session_id: session,
        completed: true,
        error: null,
        api_calls: 3,
        tool_calls: [{ name: "read_file" }, { name: "write_file" }],
      });
      expect(requests).toHaveLength(4);
      expect(readFileSync(join(cwd, "fonte.txt"), "utf8")).toBe(data);
      const file = join(cwd, artifact);
      expect(readFileSync(file, "utf8")).toBe(data);
      const written = statSync(file);
      const committed = snapshot();
      expect(committed.effects).toEqual([]);
      expect(
        committed.messages.filter((message) => (message as { role: string }).role === "user"),
      ).toEqual([expect.objectContaining({ content: task })]);

      phase = "hold";
      arrived = new Promise<void>((resolve) => {
        received = resolve;
      });
      const owner = cli(url, "Continue.", watch, session);
      work.push(owner);
      await Promise.race([
        arrived,
        owner.done.then((result) => {
          throw new Error("saída prematura " + result.stderr);
        }),
      ]);
      expect(requests.at(-1)).toContain(task);
      const owned = snapshot();
      expect(owned.messages).toEqual(committed.messages);
      const rival = cli(url, task, watch, session);
      work.push(rival);
      const busy = await rival.done;
      expect(busy.code, busy.stderr).toBe(1);
      expect(JSON.parse(busy.stdout)).toMatchObject({
        error: "CHAT_SESSION_BUSY",
        api_calls: 0,
        tool_calls: [],
      });
      expect(requests).toHaveLength(5);
      expect(snapshot()).toEqual(owned);
      expect(statSync(file).mtimeMs).toBe(written.mtimeMs);
      expect(statSync(file).ino).toBe(written.ino);
      if (!release) throw new Error("provedor não recebeu o turno em disputa");
      release();
      expect((await owner.done).code).toBe(0);
      const after = snapshot();
      expect(after.effects).toEqual([]);
      expect(after.messages.slice(0, committed.messages.length)).toEqual(committed.messages);
      expect(after.session).toEqual([
        expect.objectContaining({
          id: session,
          chat_request_id: (committed.session[0] as { chat_request_id: unknown }).chat_request_id,
        }),
      ]);
      expect(requests).toHaveLength(5);
    } finally {
      for (const { processHandle } of work)
        if (processHandle.exitCode === null && processHandle.signalCode === null)
          processHandle.kill("SIGKILL");
      await Promise.all(work.map(({ done }) => done));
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

async function chat(input: string, session?: string) {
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
      ...(session === undefined ? [] : [["--session", session] as const]),
    ]),
  });
  return {
    ...result,
    ...(JSON.parse(result.stdout) as { error: string | null; session_id: string }),
  };
}

function withSession<T>(write: (db: Database.Database) => T) {
  const connection = openStateForEnvironment(environment());
  try {
    new SessionRepository(connection.database).createSession({
      id: "retomada",
      source: "cli",
      model: "probe",
      systemPrompt: "responda",
      cwd,
    });
    return write(connection.database);
  } finally {
    connection.close();
  }
}

it("reconhece apenas as frases exatas após --session e conserva o chat livre", async () => {
  const post = vi.spyOn(NativeChatHttpPort.prototype, "post").mockResolvedValue(response());
  expect((await chat("continue")).code).toBe(0);
  expect((await chat("resume", "inexistente")).error).toBe("session not found: inexistente");
  withSession(() => undefined);
  for (const text of [
    " continue ",
    "Continuar!",
    "Pode\t  CONTINUAR.",
    "prossiga?",
    "Retome",
    "resume.",
  ]) {
    expect(await chat(text, "retomada")).toMatchObject({ code: 1, error: blocked });
  }
  expect(post).toHaveBeenCalledOnce();
  expect((await chat("Continue a soma de 18 e 34.", "retomada")).code).toBe(0);
  expect((await chat("Resume", "retomada")).code).toBe(0);
  expect(post).toHaveBeenCalledTimes(3);
  expect(post.mock.calls[2]?.[0].body).toContain("Continue a soma de 18 e 34.");
});

it("mantém a precedência do efeito pendente sem chamar o provedor", async () => {
  const post = vi.spyOn(NativeChatHttpPort.prototype, "post").mockResolvedValue(response());
  withSession((db) =>
    db
      .prepare("INSERT INTO chat_effects(session_id, pending) VALUES (?, ?)")
      .run("retomada", "entrega-pendente"),
  );
  const before = snapshot();
  expect(await chat("Continue", "retomada")).toMatchObject({
    code: 1,
    error: "CHAT_EFFECT_UNCERTAIN",
  });
  expect(post).not.toHaveBeenCalled();
  expect(snapshot()).toEqual(before);
});

it.each([
  ["retomada", "paused", true, true],
  ["outra-sessao", "paused", true, false],
  ["retomada", "cancelled", true, false],
  ["retomada", "paused", false, false],
] as const)(
  "preserva só o fluxo pausado com vínculo comprovado (%s, %s, %s)",
  async (owner, status, intact, allowed) => {
    const post = vi.spyOn(NativeChatHttpPort.prototype, "post").mockResolvedValue(response());
    withSession((db) => {
      const run = "fluxo-1390";
      const segment = "etapa-1";
      const child = {
        node: "ler",
        path: join(cwd, "leitura.txt"),
        required: true,
        verify: "text",
      } as const;
      const rawSpec = {
        meta: { name: "prova-ligacao", contracts: { children: [child] } },
        nodes: [
          { id: "ler", type: "agent", prompt: "Leia a fonte" },
          { id: "pausa", type: "checkpoint", prompt: "Pode prosseguir?", depends_on: ["ler"] },
        ],
      };
      const spec = validateSpec(rawSpec);
      if (isValidationError(spec)) throw new Error(JSON.stringify(spec.issues));
      const node = spec.node("ler");
      if (!node) throw new Error("nó de teste ausente");
      const identity = childIdentity(spec, {}, owner, home, run);
      const receipt = sealReceipt({
        ...identity(node, child.path),
        version: 1,
        required: child.required,
        verify: child.verify,
        status: "missing",
        cost: "unknown",
        segment: digest("segmentId", segment),
        source_segment: digest("segmentId", segment),
        sub_id: null,
        attempt: 1,
        turn: 1,
        cell: null,
        response: null,
        physical: null,
        sha256: null,
      });
      const entries = [{ node: "ler", phase: "pending", cost: "unknown", usage: null }];
      const spent = usage();
      const childRecovery = {
        entries,
        spent,
        checksum: digest("childRecovery", [[receipt], entries, spent]),
      };
      db.prepare(
        `INSERT INTO workflow_run_state
      (run_id, status, spec_json, args_json, audit_segment_id, pause_payload_json, updated_at)
      VALUES (?, ?, ?, '{}', ?, ?, 1)`,
      ).run(
        run,
        status,
        JSON.stringify(rawSpec),
        segment,
        JSON.stringify({
          child_receipts: [intact ? receipt : { ...receipt, checksum: "invalido" }],
          child_recovery: childRecovery,
        }),
      );
    });
    if (!allowed) {
      expect(await chat("Continue", "retomada")).toMatchObject({ code: 1, error: blocked });
      expect(post).not.toHaveBeenCalled();
      return;
    }
    post.mockResolvedValueOnce(
      response({ name: "workflow_status", arguments: { run_id: "fluxo-1390" } }),
    );
    expect(await chat("Continue", "retomada")).toMatchObject({ code: 0, error: null });
    const body = (index: number) =>
      JSON.parse(post.mock.calls[index]?.[0].body ?? "{}") as {
        messages: { role: string; content: string | null }[];
      };
    expect(body(0).messages.find((message) => message.role === "user")?.content).toContain(
      "run_id: fluxo-1390",
    );
    expect(body(1).messages.find((message) => message.role === "tool")?.content).toContain(
      '"status":"paused"',
    );
    expect(snapshot().messages[0]).toMatchObject({ role: "user", content: "Continue" });
  },
);

it("deixa outra conexão gravar durante a descoberta e recusa promover um snapshot vencido", () => {
  withSession((database) => {
    expect(database.pragma("journal_mode", { simple: true })).toBe("wal");
    const writer = new Database(join(home, "state.db"), { fileMustExist: true, timeout: 10 });
    try {
      const lease = new ChatEffects(database, "retomada");
      let writes = 0;
      expect(() =>
        lease.claim("short", undefined, () => {
          writes = writer
            .prepare("INSERT INTO state_meta VALUES ('controle_1390', 'ok')")
            .run().changes;
        }),
      ).toThrow("CHAT_SESSION_BUSY");
      expect(writes).toBe(1);
      expect(database.prepare("SELECT 1 FROM chat_effects").get()).toBeUndefined();
      expect(database.prepare("SELECT 1 FROM messages").get()).toBeUndefined();
    } finally {
      writer.close();
    }
  });
});

const auditPrefix = "a".repeat(64);
const exactBoundary = "a".repeat(63) + "🧰";
const workflowCases = [
  ["soma", null, true],
  ["soma.parcial", null, true],
  ["soma.ação", null, true],
  [" leitura/ação ", null, true],
  [exactBoundary, null, true],
  ["soma", "sub", true],
  ["soma.ação", "sub.ação", true],
  [auditPrefix + "x", "sub", false],
  ["soma", auditPrefix + "x", false],
] as const;

it.each(
  workflowCases.flatMap((example) => [false, true].map((watch) => [...example, watch] as const)),
)(
  "confere a pausa real da folha %s (raiz %s, retoma %s, observação %s)",
  async (nodeId, rootId, allowed, watch) => {
    const nested = rootId !== null;
    let parent = 0;
    let leaves = 0;
    let runId = "";
    let first: ReturnType<typeof cli> | undefined;
    let phase: "start" | "continue" = "start";
    let serverFailure: unknown;
    let linked = false;
    const processes: ReturnType<typeof cli>[] = [];
    const agent = { id: nodeId, type: "agent", prompt: "Some dois com três." };
    const dependency = nested ? { id: rootId, type: "workflow", ref: "interno" } : agent;
    if (nested) {
      const templates = join(home, "workflows");
      mkdirSync(templates, { recursive: true });
      writeFileSync(
        join(templates, "interno.json"),
        JSON.stringify({ meta: { name: "Interno" }, nodes: [agent] }),
      );
    }
    const spec = {
      meta: { name: "Conferência" },
      nodes: [
        dependency,
        {
          id: "aguarde",
          type: "checkpoint",
          prompt: "Pode continuar?",
          depends_on: [dependency.id],
        },
        ...(rootId === auditPrefix + "x"
          ? [{ id: auditPrefix, type: "workflow", ref: "interno", depends_on: ["aguarde"] }]
          : []),
      ],
    };
    const server = createServer((request, response) => {
      let raw = "";
      request.setEncoding("utf8").on("data", (text: string) => {
        raw += text;
      });
      request.on("end", () => {
        const received = { raw, response, at: Date.now() };
        try {
          const parsed = JSON.parse(raw) as {
            stream?: boolean;
            messages: { role: string; content: string }[];
          };
          if (parsed.stream) {
            leaves++;
            respond(received, "Cinco.");
            return;
          }
          parent++;
          if (phase === "continue") {
            linked ||= parsed.messages.some(
              ({ role, content }) => role === "user" && content.includes("run_id: " + runId),
            );
            respond(received, "Cinco. O trabalho está em pausa.");
          } else if (parent === 1) {
            respond(received, "", [call("run_workflow", { spec }, privateText + "inicio")]);
          } else if (parent === 2) {
            const started = JSON.parse(toolOutput(received, "inicio") ?? "{}") as {
              run_id?: string;
            };
            if (!started.run_id) throw new Error("fluxo não iniciou");
            runId = started.run_id;
            respond(received, "", [
              call("workflow_status", { run_id: runId, wait: true }, privateText + "espera"),
            ]);
          } else {
            const state = JSON.parse(toolOutput(received, "espera") ?? "{}") as { status?: string };
            if (state.status !== "paused" || !first?.processHandle.kill("SIGINT"))
              throw new Error("a execução não pausou");
          }
        } catch (error) {
          serverFailure = error;
          respond(received, "Falha na bancada.");
        }
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("sem porta de teste");
    const url = "http://127.0.0.1:" + String(address.port);
    function run(input: string, session?: string, flags: readonly string[] = []) {
      const result = cli(url, input, watch, session, flags);
      processes.push(result);
      return result;
    }
    try {
      first = run("Some dois e três e aguarde minha confirmação.");
      expect((await first.done).code).not.toBe(0);
      if (serverFailure) throw new Error("falha no provedor local", { cause: serverFailure });
      expect({ parent, leaves }).toEqual({ parent: 3, leaves: 1 });
      const original = inspect((db) =>
        db
          .prepare(
            `SELECT s.parent_session_id AS session, w.audit_segment_id AS segment, w.status,
          a.node_id AS node, a.payload_json AS event,
          (SELECT count(*) FROM messages WHERE session_id = s.parent_session_id) AS history,
          json_extract(w.pause_payload_json, '$.child_receipts') AS receipts, c.pending
         FROM workflow_run_state w JOIN workflow_audit_events a
           ON a.run_id = w.run_id AND a.segment_id = w.audit_segment_id
         JOIN sessions s ON s.id = a.sub_id JOIN chat_effects c ON c.session_id = s.parent_session_id
         WHERE w.run_id = ? AND a.event_type = 'leaf.started'`,
          )
          .get(runId),
      ) as { session: string; segment: string; pending: string; event: string };
      const auditId = nodeId === auditPrefix + "x" ? auditPrefix : nodeId;
      const auditRoot = rootId === auditPrefix + "x" ? auditPrefix : rootId;
      expect(original).toMatchObject({
        status: "paused",
        history: 0,
        receipts: null,
        node: auditId,
      });
      expect(JSON.parse(original.event)).toMatchObject({
        identity: { node_path: [auditId] },
        data: { node_path: auditRoot === null ? [auditId] : [auditRoot, auditId] },
      });
      phase = "continue";
      const ack = await run("Resolvido", original.session, ["--ack-effects", original.pending])
        .done;
      expect(ack.code, ack.stderr).toBe(0);
      function editTestState<T>(update: (db: Database.Database) => T): T {
        const db = new Database(join(home, "state.db"), { fileMustExist: true });
        try {
          return update(db);
        } finally {
          db.close();
        }
      }
      const change = (sql: string, ...values: (string | null)[]) =>
        editTestState((db) => db.prepare(sql).run(...values));
      const assertBlocked = async (label: string, flags: readonly string[] = []) => {
        const outcome = await run("continue", original.session, flags).done;
        expect(JSON.parse(outcome.stdout), label).toMatchObject({ error: blocked, api_calls: 0 });
      };
      if (!allowed) {
        await assertBlocked("a auditoria recortou o nome");
        expect({ parent, leaves }).toEqual({ parent: 3, leaves: 1 });
        return;
      }
      const segmentSql = "UPDATE workflow_run_state SET audit_segment_id = ? WHERE run_id = ?";
      const parentSql = "UPDATE sessions SET parent_session_id = ? WHERE source = 'orchestration'";
      editTestState((db) => {
        const add = db.prepare(
          "INSERT INTO workflow_run_state (run_id, status, updated_at) VALUES (?, 'paused', 1)",
        );
        for (let i = 0; i < 70; i++) add.run("pausa-sem-vinculo-" + String(i));
        db.exec("DROP INDEX IF EXISTS idx_wrs_paused_receipt_session");
        const payload = db.prepare(
          "UPDATE workflow_run_state SET pause_payload_json = ? WHERE run_id = ?",
        );
        payload.run("{quebrado", "pausa-sem-vinculo-0");
        payload.run(" ".repeat(1024 * 1024 + 1) + "{}", "pausa-sem-vinculo-1");
      });
      change(segmentSql, "antigo", runId);
      await assertBlocked("segmento divergente");
      change(segmentSql, original.segment, runId);
      change(parentSql, null);
      await assertBlocked("sessão filha sem vínculo");
      change(parentSql, original.session);
      const initialRun = runId;
      parent = 0;
      leaves = 0;
      phase = "start";
      first = run("Some dois e três e aguarde minha confirmação.", original.session);
      expect((await first.done).code).not.toBe(0);
      if (serverFailure) throw new Error("falha no provedor local", { cause: serverFailure });
      expect(runId).not.toBe(initialRun);
      const next = inspect((db) =>
        db.prepare("SELECT pending FROM chat_effects WHERE session_id = ?").get(original.session),
      ) as { pending: string };
      phase = "continue";
      expect(
        (await run("Resolvido", original.session, ["--ack-effects", next.pending]).done).code,
      ).toBe(0);
      await assertBlocked("duas pausas vinculadas");
      change("UPDATE workflow_run_state SET status = 'cancelled' WHERE run_id = ?", runId);
      runId = initialRun;
      const updateAudit = "UPDATE workflow_audit_events SET payload_json = ";
      const auditRow = "WHERE run_id = ? AND event_type = 'leaf.started'";
      if (!nested && !watch && nodeId === "soma")
        change(updateAudit + "json_remove(payload_json, '$.data') " + auditRow, runId);
      const setPath = (field: string, path: readonly string[] | null) =>
        change(
          updateAudit + "json_set(?, ?, json(?)) " + auditRow,
          original.event,
          `$.${field}.node_path`,
          JSON.stringify(path),
          runId,
        );
      if (nodeId === "soma.ação" || rootId === "sub.ação") {
        setPath("data", nested ? [rootId.normalize("NFD"), nodeId] : [nodeId.normalize("NFD")]);
        await assertBlocked("nome canonicamente equivalente com bytes diferentes");
        change(updateAudit + "? " + auditRow, original.event, runId);
      }
      if (rootId === "sub" && !watch) {
        for (const [field, path] of [
          ["data", ["ausente", nodeId]],
          ["data", ["aguarde", nodeId]],
          ["data", [dependency.id, "outra-folha"]],
          ["data", [dependency.id, "outro-sub", nodeId]],
          ["data", [nodeId]],
          ["data", null],
          ["identity", [nodeId, dependency.id]],
        ] as const) {
          setPath(field, path);
          await assertBlocked(JSON.stringify(path));
        }
        change(updateAudit + "? " + auditRow, original.event, runId);
        rmSync(join(home, "workflows", "interno.json"));
      }
      await assertBlocked("ferramentas indisponíveis", ["--no-tools"]);
      const resumed = await run("continue", original.session).done;
      expect(resumed.code, resumed.stderr).toBe(0);
      expect(linked).toBe(true);
      expect({ parent, leaves }).toEqual({ parent: 4, leaves: 1 });
    } finally {
      for (const { processHandle } of processes)
        if (processHandle.exitCode === null && processHandle.signalCode === null)
          processHandle.kill("SIGKILL");
      await Promise.all(processes.map(({ done }) => done));
      server.closeAllConnections();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    }
  },
  45000,
);
