import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import { ClientPool } from "../src/agent/client-pool.js";
import { runCli } from "../src/cli.js";
import {
  ChatCompletionsModel,
  ConversationRuntime,
  SqliteConversationRepository,
} from "../src/conversation/index.js";
import { driveGatewayTurn } from "../src/gateway/turn.js";
import { createChildRunner } from "../src/orchestration/child-runner.js";
import { OrchestrationCore } from "../src/orchestration/core.js";
import { getProviderProfile } from "../src/providers/index.js";
import {
  LockRepository,
  WorkflowRepository,
  openStateDatabase,
  SessionRepository,
  stateDatabasePath,
} from "../src/state/index.js";
import {
  ChatCompletionsClient,
  ChatCompletionsTransport,
  classifyProviderError,
  emptyPartialStream,
  NativeChatHttpPort,
  ProviderCallFailed,
  StreamAbortedError,
} from "../src/transports/index.js";

import { OrchestrationChildRuntime } from "../src/workflow/orchestration-runtime.js";
import { WorkflowService } from "../src/workflow/service.js";

const privateText = "trecho-confidencial";
const secret = "sk-SEGREDO-1237";
const usage = {
  prompt_tokens: 12,
  completion_tokens: 4,
  prompt_tokens_details: { cached_tokens: 2 },
};
const measured = { inputTokens: 10, outputTokens: 4, cacheReadTokens: 2 };
const done = "data: [DONE]\n\n";
const choice = (finish_reason: string | null, delta: object = {}) => ({
  choices: [{ delta, finish_reason }],
});
const delta = choice(null, { content: privateText });
const stop = choice("stop");
const fault = (code: number | string) => ({
  error: { code, message: secret, metadata: { raw: privateText } },
});
const tool = (args: string) => ({
  tool_calls: [{ id: "c", index: 0, function: { name: "write_file", arguments: args } }],
});
const sse = (...frames: unknown[]) =>
  frames.map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join("");

function response(body: string) {
  return {
    body: Buffer.from(body),
    headers: new Headers({
      "content-type": body.startsWith("{") ? "application/json" : "text/event-stream",
    }),
    status: 200,
  };
}

function queue(...bodies: string[]) {
  const post = vi.fn(() => {
    const body = bodies.shift();
    if (body === undefined) throw new Error("POST inesperado");
    return Promise.resolve(response(body));
  });
  const client = new ChatCompletionsClient({
    apiKey: "fixture",
    baseUrl: "http://fixture.invalid/v1",
    http: { post },
    transport: new ChatCompletionsTransport(),
  });
  return { client, post };
}

describe("Chat Completions com HTTP 200 (#1237)", () => {
  it.each([
    ["sem término", sse(delta), "INCOMPLETE"],
    ["só sentinela", done, "INCOMPLETE"],
    ["sentinela sem término", sse(delta) + done, "INCOMPLETE"],
    ["só medição", sse({ usage }), "INCOMPLETE"],
    ["comentário sem término", ": keepalive\n\n", "INCOMPLETE"],
    ["vazio", "", "INCOMPLETE"],
    [
      "JSON em vez de SSE",
      JSON.stringify({ choices: [{ message: { content: privateText }, finish_reason: "stop" }] }),
      "INVALID_STREAM",
    ],
    ["HTML", "<p>" + secret + "</p>", "INVALID_STREAM"],
    ["evento quebrado", "data: " + secret + "\n\n", "INVALID_STREAM"],
    ["erro após término", sse(delta, stop, fault(secret)), "ERROR"],
    ["erro após sentinela", sse(stop) + done + sse(fault(secret)), "ERROR"],
    ["erro nomeado", sse(stop) + "event: error\ndata: [DONE]\n\n", "ERROR"],
    ["erro e sucesso juntos", sse({ ...stop, ...fault(secret) }), "ERROR"],
    ["erro no término", sse(delta, choice("error"), stop), "ERROR"],
    ["erro na escolha", sse({ choices: [{ ...fault(secret), finish_reason: "stop" }] }), "ERROR"],
    ["delta depois do término", sse(stop, delta), "INVALID_STREAM"],
    ["término duplicado", sse(stop, stop), "INVALID_STREAM"],
    ["sentinela antes do término", done + sse(stop), "INVALID_STREAM"],
  ])("falha com causa local e sem citar o corpo em %s", async (_, body, code) => {
    const { client, post } = queue(body);
    const error: unknown = await client.stream({}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderCallFailed);
    expect(error).toMatchObject({
      code: "CHAT_COMPLETIONS_" + code,
      message: expect.stringContaining("CHAT_COMPLETIONS_" + code) as unknown,
    });
    expect(String(error) + JSON.stringify(error)).not.toMatch(/SEGREDO|confidencial/u);
    expect(post).toHaveBeenCalledOnce();
  });

  it.each([
    [429, "quota_exhausted"],
    ["402", "quota_exhausted"],
    ["insufficient_quota", "quota_exhausted"],
    [401, "auth_failed"],
    ["403", "auth_failed"],
    ["invalid_api_key", "auth_failed"],
    [503, "route_fault"],
    ["overloaded_error", "route_fault"],
    [secret, "unknown"],
  ] as const)("classifica o código do provedor sem repassar o conteúdo %#", async (code, kind) => {
    const error = { ...fault(code), usage };
    for (const [method, body] of [
      ["stream", sse(delta, error)],
      ["stream", "event: error\n" + sse({ ...error.error, usage })],
      ["stream", JSON.stringify(error)],
      [
        "create",
        JSON.stringify({
          ...error,
          choices: [{ finish_reason: "stop", message: { content: privateText } }],
        }),
      ],
    ] as const) {
      const { client, post } = queue(body);
      const cause: unknown = await client[method]({}).catch((e: unknown) => e);
      expect(cause).toMatchObject({ code: "CHAT_COMPLETIONS_ERROR", usage: measured });
      expect(classifyProviderError(cause)).toBe(kind);
      expect(String(cause) + JSON.stringify(cause)).not.toMatch(/SEGREDO|confidencial/u);
      expect(post).toHaveBeenCalledOnce();
    }
  });

  it.each([
    ["{}", "INVALID_RESPONSE"],
    ['{"choices":[]}', "INVALID_RESPONSE"],
    [secret, "INVALID_RESPONSE"],
    [JSON.stringify({ choices: [{ message: { content: privateText } }] }), "INCOMPLETE"],
    [JSON.stringify({ choices: [{ finish_reason: null, message: tool("{}") }] }), "INCOMPLETE"],
    [JSON.stringify({ choices: [{ finish_reason: "error", message: tool("{}") }] }), "ERROR"],
  ])("não aceita sucesso vazio ou ambíguo em JSON %#", async (body, code) => {
    const { client } = queue(body);
    const cause: unknown = await client.create({}).catch((e: unknown) => e);
    expect(cause).toMatchObject({ code: "CHAT_COMPLETIONS_" + code });
    expect(String(cause) + JSON.stringify(cause)).not.toMatch(/SEGREDO|confidencial/u);
  });

  it.each([
    ["stop", "stop"],
    ["length", "length"],
    ["content_filter", "content_filter"],
    ["vendor_done", "stop"],
  ])("aceita %s e usage avulso depois do término", async (reason, finishReason) => {
    const body = ": keepalive\r\n\r\n" + sse(delta, choice(reason), { usage }) + done;
    const { client } = queue(body);
    await expect(client.stream({})).resolves.toMatchObject({
      content: privateText,
      finishReason,
      usage: measured,
    });
  });

  it.each(["length", "content_filter"])(
    "descarta o lote de ferramentas com %s em JSON e SSE sem reaproveitar uma alegação truncada",
    async (finish_reason) => {
      const message = { content: "corte", ...tool("{}") };
      const { client } = queue(
        JSON.stringify({
          choices: [{ finish_reason, message: { ...message, reasoning_content: "ideia" } }],
          usage,
        }),
        sse(choice(null, message), choice(finish_reason), { usage }),
      );
      const expected = {
        content: finish_reason === "length" ? null : "corte",
        finishReason: finish_reason,
        toolCalls: [],
        usage: measured,
        ...(finish_reason === "length" ? { reasoning: null } : {}),
      };
      await expect(client.create({})).resolves.toMatchObject(expected);
      await expect(client.stream({})).resolves.toMatchObject(expected);
    },
  );

  it.each(["", null, undefined, '{"path":'])(
    "não inventa argumentos para uma chamada JSON cortada %#",
    async (args) => {
      const call = { id: "c", function: { name: "write_file", arguments: args } };
      const { client } = queue(
        JSON.stringify({
          choices: [{ finish_reason: "tool_calls", message: { tool_calls: [call] } }],
          usage,
        }),
      );
      await expect(client.create({})).rejects.toMatchObject({
        code: "CHAT_COMPLETIONS_INVALID_TOOL_CALL",
        usage: measured,
      });
    },
  );

  it("não perde a medição anterior quando o último evento chega cortado", async () => {
    const { client } = queue(sse(delta, { usage }) + "dat");
    await expect(client.stream({})).rejects.toMatchObject({
      code: "CHAT_COMPLETIONS_INVALID_STREAM",
      usage: measured,
    });
  });

  it("reconstitui o parcial no cancelamento sem exigir término", async () => {
    const partialBody = Buffer.from(sse(delta) + 'data: {"choices":');
    const cause = new Error("cancelado");
    const client = new ChatCompletionsClient({
      apiKey: "fixture",
      baseUrl: "http://fixture.invalid",
      transport: new ChatCompletionsTransport(),
      http: {
        post: () =>
          Promise.reject(new StreamAbortedError(emptyPartialStream, { partialBody, cause })),
      },
    });
    const onText = vi.fn();
    await expect(client.stream({}, { onText })).rejects.toMatchObject({
      name: "StreamAbortedError",
      cause,
      partial: { text: privateText, usage: null },
    });
    expect(onText).toHaveBeenCalledExactlyOnceWith(privateText);
  });
});

function state() {
  const db = openStateDatabase(":memory:", { journalMode: (_, mode) => mode });
  onTestFinished(() => {
    db.close();
  });
  const sessions = new SessionRepository(db.database, () => 1000, db.ftsEnabled);
  const repository = new SqliteConversationRepository(sessions);
  repository.createSession({ id: "s", systemPrompt: "sys", model: "m", cwd: "/tmp" });
  return { repository, sessions, db };
}

function leaf(...bodies: string[]) {
  const profile = getProviderProfile("openai");
  if (!profile) throw new Error("perfil ausente");
  const { sessions, db } = state();
  const { client, post } = queue(...bodies);
  const dispatch = vi.fn(() => Promise.resolve("gravado"));
  const runner = createChildRunner({
    sessions,
    parentSessionId: "s",
    clientPool: new ClientPool(profile, client, { home: "/tmp", environment: {} }),
    baseDispatch: dispatch,
    parentToolDefinitions: [],
    defaultModel: "m",
    cwd: "/tmp",
    idSource: () => "unused",
    clock: () => 1000,
    childMaxIterations: 3,
  });
  return { db, sessions, post, dispatch, runner };
}

describe("falha fora do transporte (#1237)", () => {
  it.each([
    [sse(delta, { usage }), "INCOMPLETE"],
    [sse(choice(null, tool('{"path":')), { usage }) + done, "INCOMPLETE"],
    [sse(choice(null, tool("{}")), { usage }), "INCOMPLETE"],
    [sse(choice("tool_calls", tool('{"path":')), { usage }), "INVALID_TOOL_CALL"],
    [sse(choice("tool_calls", tool("")), { usage }), "INVALID_TOOL_CALL"],
    [sse(choice("tool_calls", tool("{}")), fault(401), { usage }), "ERROR"],
  ])(
    "gateway acusa a falha, preserva a medição e não despacha nem salva a resposta %#",
    async (body, code) => {
      const { repository } = state();
      const { client, post } = queue(body);
      const dispatch = vi.fn(() => Promise.resolve({ role: "tool", content: "gravado" }));
      const runtime = new ConversationRuntime({
        repository,
        transport: new ChatCompletionsModel(client, true),
        promptSnapshot: () => "sys",
        idSource: () => "s",
        clock: () => 1000,
        toolDispatcher: { dispatch },
      });
      const result = await driveGatewayTurn({
        runtime,
        sessionId: "s",
        text: "inicie",
        provider: "openai",
        model: "m",
        cwd: "/tmp",
        signal: new AbortController().signal,
        onDelta: vi.fn(),
      });
      expect(result).toMatchObject({
        status: "error",
        warning: expect.stringContaining("CHAT_COMPLETIONS_" + code) as unknown,
      });
      expect(JSON.stringify(result)).not.toMatch(/SEGREDO|confidencial/u);
      expect(dispatch).not.toHaveBeenCalled();
      expect(post).toHaveBeenCalledOnce();
      expect(repository.loadMessages("s")).toEqual([]);
      expect(repository.summary("s")).toMatchObject({ ...measured, apiCallCount: 1 });
    },
  );

  it.each([true, false])(
    "folha preserva o consumo anterior e sinaliza medição ausente (medida=%s)",
    async (reported) => {
      const { sessions, post, dispatch, runner } = leaf(
        sse(choice("tool_calls", tool("{}")), { usage }),
        sse(delta, fault(429), ...(reported ? [{ usage }] : [])),
      );
      const result = await runner(
        "leaf",
        { prompt: "faça", workflowSandbox: true, wrapDispatch: (fn) => fn },
        "sys",
        () => [],
        new AbortController().signal,
      );
      expect(result).toMatchObject({
        status: "error",
        errorKind: "quota_exhausted",
        tokensIn: reported ? 20 : 10,
        tokensOut: reported ? 8 : 4,
        usageUncertain: !reported,
        output: expect.stringContaining("CHAT_COMPLETIONS_ERROR") as unknown,
      });
      expect(JSON.stringify(result)).not.toMatch(/SEGREDO|confidencial/u);
      expect(post).toHaveBeenCalledTimes(2);
      expect(dispatch).toHaveBeenCalledOnce();
      expect(sessions.loadMessages("leaf")).toEqual([]);
    },
  );

  it("workflow falha, cobra a folha uma vez e não libera o nó dependente", async () => {
    const { db, post, dispatch, runner } = leaf(sse(delta, { usage }) + done);
    let sequence = 0;
    const core = new OrchestrationCore({
      runChild: runner,
      idSource: () => "leaf-" + String(++sequence),
      maxSubsessions: 4,
      maxParallel: 2,
      buildSubagentPrompt: () => "sys",
    });
    const repository = new WorkflowRepository(db.database);
    const service = new WorkflowService({
      runtime: new OrchestrationChildRuntime(core),
      store: {
        repository,
        locks: new LockRepository(db.database),
        database: db.database,
        holder: "test",
        ttl: 900,
        ownershipOf: () => ({ fence: 0, holder: "test", now: 1000 }),
      },
    });
    try {
      const started = service.start(
        {
          meta: { name: "stream" },
          nodes: [
            { id: "draft", type: "agent", prompt: "escreva", retries: 0 },
            { id: "check", type: "agent", prompt: "confira ${draft}" },
          ],
        },
        {},
      );
      if ("error" in started) throw new Error(started.error);
      const result = await service.status(started.run_id, true);
      expect(result).toMatchObject({ status: "failed", outputs: { draft: null, check: null } });
      expect(JSON.stringify(result)).not.toContain(privateText);
      const spend = repository.getRunSpend(started.run_id);
      expect(Number(spend?.tokens_in)).toBe(10);
      expect(Number(spend?.tokens_out)).toBe(4);
      expect(post).toHaveBeenCalledOnce();
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      await service.shutdown();
    }
  });

  it.each([true, false])("chat falha e guarda só o consumo em SQLite (--json=%s)", async (json) => {
    const root = mkdtempSync(join(tmpdir(), "lohra-stream-"));
    const environment = {
      HOME: root,
      LOHRA_HOME: join(root, ".lohra"),
      LOHRA_PROVIDER_BASE_URL: "http://127.0.0.1:1/v1",
    };
    const post = vi.spyOn(NativeChatHttpPort.prototype, "post");
    onTestFinished(() => {
      post.mockRestore();
      rmSync(root, { recursive: true, force: true });
    });
    const error = { ...fault(401), usage };
    post.mockResolvedValue(response(json ? JSON.stringify(error) : sse(delta, error)));
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(
      [
        "chat",
        "--provider",
        "ollama",
        "--model",
        "m",
        "--no-input",
        ...(json ? ["--json"] : []),
        "teste",
      ],
      {
        cwd: root,
        environment,
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      },
    );
    expect(code).toBe(1);
    expect(err.join("")).toContain("CHAT_COMPLETIONS_ERROR");
    expect([...err, ...out].join("")).not.toMatch(/SEGREDO|confidencial/u);
    if (json)
      expect(JSON.parse(out.join(""))).toMatchObject({
        completed: false,
        api_calls: 1,
        output: null,
        usage_total: { input_tokens: 10, output_tokens: 4, cache_read_tokens: 2 },
      });
    expect(post).toHaveBeenCalledOnce();
    const db = openStateDatabase(stateDatabasePath(environment));
    try {
      expect(
        db.database.prepare("SELECT content FROM messages WHERE role = 'assistant'").all(),
      ).toEqual([]);
      expect(
        db.database.prepare("SELECT input_tokens, output_tokens FROM sessions").get(),
      ).toMatchObject({ input_tokens: 10n, output_tokens: 4n });
    } finally {
      db.close();
    }
  });
});
