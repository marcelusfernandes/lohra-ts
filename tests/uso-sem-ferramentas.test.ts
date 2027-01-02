import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";

import { errorEnvelope } from "../src/conversation/envelope.js";
import { UnexpectedToolCallError } from "../src/conversation/errors.js";

const artifact = "entrega.txt";
const prompt = "Informe o resultado.";
const remoteText = "texto-remoto-privado-1379";
const remoteReasoning = "raciocinio-remoto-privado-1379";
const fileContent = "argumento-remoto-privado-1379";
const rejected = "provider returned tool_calls while tools are disabled";
const usage = { prompt_tokens: 12, completion_tokens: 4 };
const tokens = { input_tokens: 12, output_tokens: 4 };
const none = { input_tokens: 0, output_tokens: 0, api_call_count: 0 };
const counted = { ...tokens, api_call_count: 1, priced_call_count: 1 };
const doubled = { input_tokens: 24, output_tokens: 8, api_call_count: 2, priced_call_count: 2 };
const failedTurn = {
  completed: false,
  error: rejected,
  api_calls: 1,
  output: null,
  reasoning: null,
  stop_reason: null,
  tool_calls: [],
};

let root: string;
let profile: string;
let cwd: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lohra-1379-"));
  profile = join(root, "perfil");
  cwd = join(root, "projeto");
  mkdirSync(profile);
  mkdirSync(cwd);
  writeFileSync(
    join(profile, "pricing.json"),
    JSON.stringify({ openrouter: { probe: { input_usd: 1_000_000, output_usd: 2_000_000 } } }),
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const responseUsage = {
  write: usage,
  "write-sem-uso": undefined,
  "write-parcial": { prompt_tokens: 12 },
  "write-zerado": { prompt_tokens: 0, completion_tokens: 0 },
  stop: usage,
} as const;

type Step = keyof typeof responseUsage;

function serverReply(step: Step, stream: boolean) {
  const writing = step !== "stop";
  const finish_reason = writing ? "tool_calls" : "stop";
  const message = writing
    ? {
        content: remoteText,
        reasoning_content: remoteReasoning,
        tool_calls: [
          {
            ...(stream ? { index: 0 } : {}),
            id: "cid",
            type: "function",
            function: {
              name: "write_file",
              arguments: JSON.stringify({ path: artifact, content: fileContent }),
            },
          },
        ],
      }
    : { content: "Concluído." };
  const measured = responseUsage[step];
  const measurement = measured === undefined ? {} : { usage: measured };
  if (!stream) return JSON.stringify({ choices: [{ message, finish_reason }], ...measurement });
  return (
    [
      { choices: [{ delta: message, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason }] },
      ...(measured === undefined ? [] : [{ choices: [], usage: measured }]),
    ]
      .map((event) => "data: " + JSON.stringify(event) + "\n\n")
      .join("") + "data: [DONE]\n\n"
  );
}

interface ChatOptions {
  session?: string;
  json?: boolean;
  enableTools?: boolean;
  beforeReply?: () => void;
}

async function chat(steps: readonly Step[], options: ChatOptions = {}) {
  const json = options.json ?? true;
  const posts: { stream?: boolean; tools?: unknown[] }[] = [];
  const server = createServer((request, response) => {
    if (request.method !== "POST") {
      request.resume();
      response.end("{}");
      return;
    }
    void text(request).then((body) => {
      const step = steps[posts.length];
      const post = JSON.parse(body) as (typeof posts)[number];
      posts.push(post);
      if (step === undefined) {
        response.writeHead(400).end("{}");
        return;
      }
      options.beforeReply?.();
      const stream = post.stream === true;
      response
        .writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" })
        .end(serverReply(step, stream));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("porta ausente");
    const processChat = spawn(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
        "chat",
        "--no-input",
        ...(json ? ["--json"] : []),
        ...(options.enableTools ? [] : ["--no-tools"]),
        "--provider",
        "openrouter",
        "--model",
        "probe",
        ...(options.session ? ["--session", options.session] : []),
        prompt,
      ],
      {
        cwd,
        timeout: 20_000,
        env: {
          HOME: root,
          PATH: process.env.PATH ?? "",
          SHELL: "/bin/sh",
          TMPDIR: root,
          CODEX_HOME: join(root, ".codex"),
          LOHRA_HOME: profile,
          LOHRA_NO_WIZARD: "1",
          LOHRA_PROVIDER_BASE_URL: "http://127.0.0.1:" + String(address.port) + "/v1",
          OPENROUTER_API_KEY: "fixture",
        },
      },
    );
    const [closed, stdout, stderr] = await Promise.all([
      once(processChat, "close"),
      text(processChat.stdout),
      text(processChat.stderr),
    ]);
    const [code, signal] = closed as [number | null, NodeJS.Signals | null];
    expect(signal, stderr).toBeNull();
    expect(posts, stderr).toHaveLength(steps.length);
    for (const post of posts) {
      expect(post.stream === true).toBe(!json);
      if (!options.enableTools) expect(post.tools ?? []).toEqual([]);
    }
    const envelope = JSON.parse(stdout) as { session_id: string };
    return { code, envelope, stdout, stderr };
  } finally {
    server.closeAllConnections();
    await once(server.close(), "close");
  }
}

function state<T>(readOrWrite: (db: Database.Database) => T): T {
  const db = new Database(join(profile, "state.db"), { fileMustExist: true });
  try {
    return readOrWrite(db);
  } finally {
    db.close();
  }
}

function snapshot() {
  return state((db) => ({
    counts: db
      .prepare(
        "SELECT input_tokens, output_tokens, api_call_count, priced_call_count FROM sessions",
      )
      .get(),
    history: db.prepare("SELECT role, content FROM messages ORDER BY id").all(),
    effects: db.prepare("SELECT pending, receipt, intent_json FROM chat_effects").all(),
    notices: db.prepare("SELECT message FROM operator_notices ORDER BY id").all(),
  }));
}

function expectRefused(result: Awaited<ReturnType<typeof chat>>) {
  expect(result.code).toBe(1);
  const history = snapshot();
  expect(existsSync(join(cwd, artifact))).toBe(false);
  for (const privateValue of [remoteText, remoteReasoning, fileContent, artifact]) {
    expect(result.stdout + result.stderr + JSON.stringify(history)).not.toContain(privateValue);
  }
  expect(
    history.effects.every((effect) => {
      const row = effect as { pending: unknown; receipt: unknown; intent_json: unknown };
      return row.pending === null && row.receipt === null && row.intent_json === null;
    }),
  ).toBe(true);
  return history;
}

it.each([
  { json: true, mode: "JSON" },
  { json: false, mode: "texto" },
])(
  "contabiliza uma resposta recusada na CLI em $mode",
  async ({ json }) => {
    const result = await chat(["write"], { json });
    expect(result.stderr).toContain(rejected);
    const { counts, history } = expectRefused(result);
    expect(history).toEqual([]);
    expect(result.envelope).toMatchObject({
      ...failedTurn,
      usage_total: tokens,
      session: counted,
    });
    expect(result.stderr).toContain("session: " + result.envelope.session_id);
    expect(counts).toEqual(counted);
  },
  30_000,
);

it("soma apenas o turno recusado a uma sessão com histórico válido", async () => {
  const seed = await chat(["stop"]);
  expect(seed.envelope).toMatchObject({ completed: true, usage_total: tokens, session: counted });
  const before = snapshot();
  const result = await chat(["write"], { session: seed.envelope.session_id });
  const { counts, history } = expectRefused(result);
  expect(history).toEqual(before.history);
  expect(result.envelope).toMatchObject({ ...failedTurn, usage_total: tokens, session: doubled });
  expect(counts).toEqual(doubled);
}, 30_000);

it("preserva a ausência de medição sem acrescentar contadores à sessão", async () => {
  const result = await chat(["write-sem-uso"]);
  const { counts, history } = expectRefused(result);
  expect(history).toEqual([]);
  expect(result.envelope).toMatchObject({
    ...failedTurn,
    usage: null,
    usage_total: null,
    cost: null,
  });
  expect(result.envelope).not.toHaveProperty("session");
  expect(counts).toMatchObject(none);
}, 30_000);

it.each([true, false])(
  "distingue medição parcial sem tarifa com JSON=%s",
  async (json) => {
    rmSync(join(profile, "pricing.json"));
    const seed = await chat(["stop"], { json: true });
    const before = snapshot();
    const result = await chat(["write-parcial"], { json, session: seed.envelope.session_id });
    const { counts, history } = expectRefused(result);
    const total = { input_tokens: 24, output_tokens: 4, api_call_count: 2, priced_call_count: 0 };
    expect(result.envelope).toMatchObject({
      ...failedTurn,
      cost: null,
      usage_total: { input_tokens: 12, output_tokens: 0, incomplete: true },
      session: total,
    });
    expect(counts).toEqual(total);
    expect(history).toEqual(before.history);
  },
  30_000,
);

it("soma o uso auxiliar e preserva a marca apenas no diagnóstico de recusa", () => {
  const counters = {
    inputTokens: 12,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  };
  const missing = { ...counters, incomplete: true } as const;
  const refusal = new UnexpectedToolCallError({
    sessionId: "fixture",
    apiCalls: 1,
    cost: null,
    usage: missing,
  });
  const input = { sessionId: "fixture", model: "probe", prompt, apiCalls: 1 };
  const extra = {
    auxCalls: 1,
    auxUsage: { ...counters, inputTokens: 3, outputTokens: 2 },
  };
  const scoped = errorEnvelope(
    { ...input, error: refusal.message, usageTotal: refusal.measured?.usage ?? null },
    extra,
  );
  expect(JSON.parse(scoped)).toMatchObject({
    usage_total: { input_tokens: 15, output_tokens: 2, incomplete: true },
    aux_calls: 1,
  });
  const other = errorEnvelope({ ...input, error: "another failure", usageTotal: missing }, extra);
  expect(JSON.parse(other)).toMatchObject({
    usage_total: { input_tokens: 15, output_tokens: 2 },
    aux_calls: 1,
  });
  expect(JSON.parse(other)).not.toHaveProperty("usage_total.incomplete");
});

it("distingue zero informado de medição ausente ou incompleta", async () => {
  const result = await chat(["write-zerado"]);
  const { counts, history } = expectRefused(result);
  const total = { ...none, api_call_count: 1, priced_call_count: 1 };
  expect(result.envelope).toMatchObject({
    ...failedTurn,
    usage_total: { input_tokens: 0, output_tokens: 0 },
    session: total,
  });
  expect(result.envelope).not.toHaveProperty("usage_total.incomplete");
  expect(counts).toEqual(total);
  expect(history).toEqual([]);
}, 30_000);

it.each([
  {
    scenario: "falha de gravação",
    sql: `CREATE TRIGGER falha BEFORE UPDATE OF input_tokens ON sessions
          BEGIN SELECT RAISE(ABORT, 'falha-sqlite-privada'); END`,
    error: "CHAT_EFFECT_STATE_ERROR",
  },
  {
    scenario: "perda de posse durante a gravação",
    sql: `CREATE TRIGGER troca AFTER UPDATE OF input_tokens ON sessions
          BEGIN UPDATE chat_effects SET holder = 'outro'; END`,
    error: "CHAT_EFFECT_FENCE_LOST",
  },
])(
  "conserva a medição no diagnóstico após $scenario",
  async ({ sql, error }) => {
    const seed = await chat(["stop"]);
    const before = snapshot();
    const result = await chat(["write"], {
      session: seed.envelope.session_id,
      beforeReply: () => state((db) => db.exec(sql)),
    });
    const { counts, history, effects } = expectRefused(result);
    expect([counts, history, effects]).toEqual([before.counts, before.history, before.effects]);
    expect(result.envelope).toMatchObject({ ...failedTurn, error, usage_total: tokens });
    expect(result.envelope).not.toHaveProperty("session");
    expect(result.stdout + result.stderr).not.toContain("falha-sqlite-privada");
  },
  30_000,
);

it("executa a gravação uma vez e termina normalmente com ferramentas habilitadas", async () => {
  const { code, envelope } = await chat(["write", "stop"], { enableTools: true });
  expect(code).toBe(0);
  expect(envelope).toMatchObject({
    completed: true,
    api_calls: 2,
    tool_calls: [{ name: "write_file" }],
    usage_total: { input_tokens: 24, output_tokens: 8 },
    session: doubled,
  });
  expect(snapshot().counts).toEqual(doubled);
  expect(readFileSync(join(cwd, artifact), "utf8")).toBe(fileContent);
}, 30_000);
