import { once } from "node:events";
import { createServer } from "node:http";

import { assert, describe, expect, it, onTestFinished, vi } from "vitest";

import { ClientPool } from "../src/agent/client-pool.js";
import {
  ChatCompletionsModel,
  ConversationRuntime,
  ConversationTurnFailedError,
  SqliteConversationRepository,
  type ModelTransport,
} from "../src/conversation/index.js";
import { createChildRunner } from "../src/orchestration/child-runner.js";
import { getProviderProfile } from "../src/providers/index.js";
import { CapacityRepository } from "../src/state/capacity-repository.js";
import { openStateDatabase, SessionRepository } from "../src/state/index.js";
import {
  ChatCompletionsClient,
  ChatCompletionsTransport,
  type ChatHttpRequest,
} from "../src/transports/index.js";

const initial = {
  prompt_tokens: 12,
  prompt_tokens_details: { cached_tokens: 2 },
  completion_tokens: 4,
};
const confirmed = { inputTokens: 10, cacheReadTokens: 2, outputTokens: 4 };
const tool = {
  tool_calls: [
    { index: 0, id: "call", function: { name: "read_file", arguments: '{"path":"a"}' } },
  ],
};
const sse = (value: unknown) => "data: " + JSON.stringify(value) + "\n\n";

function reply(message: object, reason: string, usage: unknown, stream: boolean) {
  const envelope = {
    choices: [{ [stream ? "delta" : "message"]: message, finish_reason: reason }],
    usage,
  };
  return {
    status: 200,
    headers: new Headers(),
    body: Buffer.from(stream ? sse(envelope) : JSON.stringify(envelope)),
  };
}

function reset(body?: string) {
  return Object.freeze(
    Object.assign(new Error("incomplete chunked read"), {
      code: "ECONNRESET",
      ...(body === undefined ? {} : { partialBody: Buffer.from(body) }),
    }),
  );
}

function fixture() {
  const db = openStateDatabase(":memory:", { journalMode: (_, mode) => mode });
  onTestFinished(() => {
    db.close();
  });
  const sessions = new SessionRepository(db.database, () => 1000, db.ftsEnabled);
  const repository = new SqliteConversationRepository(sessions);
  repository.createSession({ id: "parent", systemPrompt: "sys", model: "m", cwd: "/tmp" });
  const repo = new CapacityRepository(db.database, 1);
  let allowed = true;
  const post = vi.fn((request: ChatHttpRequest) => {
    expect(Object.getOwnPropertySymbols(request)).toEqual([]);
    expect(request.body).not.toMatch(/chatAttempt|chatProgress|canStart|segredo-local/u);
    return Promise.resolve(reply({ content: "ok" }, "stop", initial, true));
  });
  const client = new ChatCompletionsClient({
    apiKey: "fixture",
    baseUrl: "http://fixture.invalid/v1",
    capacity: { repo, origin: "segredo-local", canStart: () => allowed },
    http: { post },
    transport: new ChatCompletionsTransport(),
  });
  const dispatch = vi.fn(() => Promise.resolve("lido"));
  const runLeaf = () => {
    const profile = getProviderProfile("openai");
    assert.isNotNull(profile);
    const runner = createChildRunner({
      sessions,
      parentSessionId: "parent",
      clientPool: new ClientPool(profile, client, { home: "/tmp", environment: {} }),
      baseDispatch: dispatch,
      parentToolDefinitions: [],
      defaultModel: "m",
      cwd: "/tmp",
      idSource: () => "unused",
      clock: () => 1000,
      childMaxIterations: 3,
    });
    return runner("leaf", { prompt: "teste" }, "sys", () => [], new AbortController().signal);
  };
  const runTurn = async (transport: ModelTransport) => {
    const runtime = new ConversationRuntime({
      repository,
      transport,
      promptSnapshot: () => "sys",
      idSource: () => "turn",
      clock: () => 1000,
      toolDispatcher: { dispatch: () => Promise.resolve({ role: "tool", content: "lido" }) },
    });
    const error: unknown = await runtime
      .runTurn({ input: "teste", model: "m", provider: "openai", cwd: "/tmp" })
      .catch((cause: unknown) => cause);
    assert.instanceOf(error, ConversationTurnFailedError);
    return error;
  };
  return {
    repo,
    client,
    sessions,
    post,
    dispatch,
    runLeaf,
    runTurn,
    deny: () => {
      allowed = false;
    },
  };
}

describe("falha de Chat após ferramenta medida (#1237)", () => {
  it.each([
    ["sem corpo", undefined, 10, 4, true],
    ["sem dados", "", 10, 4, true],
    ["comentário", ": ping\n\n", 10, 4, true],
    ["erro", sse({ error: { code: 429, message: "corpo-privado" } }), 10, 4, true],
    ["erro tipado", sse({ type: "error", error: { code: 429 } }), 10, 4, true],
    ["erro nomeado", "event: error\n" + sse({ code: 429 }), 10, 4, true],
    ["erro e uso vazio", sse({ type: "error", usage: {} }), 10, 4, true],
    ["último evento truncado", 'data: {"error":', 10, 4, true],
    ["só entrada", sse({ usage: { prompt_tokens: 3 } }), 13, 4, true],
    ["só saída", sse({ usage: { completion_tokens: 2 } }), 10, 6, true],
    ["zero informado", sse({ usage: { prompt_tokens: 0, completion_tokens: 0 } }), 10, 4, false],
    [
      "medição repetida",
      sse({ usage: { prompt_tokens: 3, completion_tokens: 1 } }).repeat(2),
      13,
      5,
      false,
    ],
  ] as const)(
    "a folha mantém o consumo no reset %s",
    async (_, body, tokensIn, tokensOut, usageUncertain) => {
      const { post, dispatch, runLeaf, sessions } = fixture();
      post
        .mockResolvedValueOnce(reply(tool, "tool_calls", initial, true))
        .mockRejectedValueOnce(reset(body));
      const result = await runLeaf();
      expect(result).toMatchObject({
        status: "error",
        errorKind: "route_fault",
        tokensIn,
        tokensOut,
        cacheReadTokens: 2,
        usageUncertain,
      });
      expect(result.partial).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain("corpo-privado");
      expect(sessions.usage("leaf")).toMatchObject({
        inputTokens: tokensIn,
        outputTokens: tokensOut,
        cacheReadTokens: 2,
        apiCallCount: 2,
      });
      expect(sessions.loadMessages("leaf")).toEqual([]);
      expect(post).toHaveBeenCalledTimes(2);
      expect(dispatch).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    "registra o reset HTTP real após os cabeçalhos (evento de erro=%s)",
    async (withEvent) => {
      let requests = 0;
      const server = createServer((request, response) => {
        request.resume();
        requests += 1;
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "transfer-encoding": "chunked",
        });
        if (requests === 1) {
          response.end(reply(tool, "tool_calls", initial, true).body);
          return;
        }
        response.flushHeaders();
        if (withEvent) response.write(sse({ error: { code: 429, message: "corpo-privado" } }));
        setTimeout(() => {
          response.destroy();
        }, 100);
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      onTestFinished(() => {
        server.close();
        server.closeAllConnections();
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("porta indisponível");
      const { sessions, runTurn } = fixture();
      const nativeClient = new ChatCompletionsClient({
        apiKey: "fixture",
        baseUrl: "http://127.0.0.1:" + String(address.port) + "/v1",
        transport: new ChatCompletionsTransport(),
      });
      const failure = await runTurn(new ChatCompletionsModel(nativeClient, true));
      expect(failure.message).toContain("incomplete chunked read");
      expect(failure.message).not.toContain("corpo-privado");
      expect(failure.usageTotal).toMatchObject({ ...confirmed, incomplete: true });
      expect(failure.apiCalls).toBe(2);
      expect(sessions.usage("turn")).toMatchObject({ ...confirmed, apiCallCount: 2 });
      expect(sessions.loadMessages("turn")).toEqual([]);
      expect(requests).toBe(2);
    },
  );

  it.each([true, false])(
    "mantém a causa congelada sem bytes e contabiliza só uma vez (stream=%s)",
    async (stream) => {
      const { client, post, runTurn, sessions } = fixture();
      const cause = reset();
      post
        .mockResolvedValueOnce(reply(tool, "tool_calls", initial, stream))
        .mockRejectedValueOnce(cause);
      const error = await runTurn(new ChatCompletionsModel(client, stream));
      expect(error.cause).toBe(cause);
      expect(error.apiCalls).toBe(2);
      expect(error.usageTotal).toMatchObject({ ...confirmed, incomplete: true });
      expect(sessions.usage("turn")).toMatchObject({ ...confirmed, apiCallCount: 2 });
      expect(post).toHaveBeenCalledTimes(2);
    },
  );

  it("um veto antes da segunda admissão não cobra uma chamada inexistente", async () => {
    const { client, post, runTurn, sessions, deny } = fixture();
    post.mockImplementationOnce(() => {
      deny();
      return Promise.resolve(reply(tool, "tool_calls", initial, true));
    });
    const error = await runTurn(new ChatCompletionsModel(client, true));
    expect(error.cause).toMatchObject({ message: "CAPACITY_DENIED" });
    expect(error.apiCalls).toBe(1);
    expect(error.usageTotal).toMatchObject(confirmed);
    expect(error.usageTotal).not.toHaveProperty("incomplete");
    expect(sessions.usage("turn")).toMatchObject({ ...confirmed, apiCallCount: 1 });
    expect(post).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "a falha na baixa preserva a contagem física (admitida=%s)",
    async (admitted) => {
      const { repo, post, runLeaf, sessions } = fixture();
      post.mockImplementationOnce(() => {
        if (admitted) {
          const complete = repo.complete.bind(repo);
          vi.spyOn(repo, "complete").mockImplementationOnce(complete).mockReturnValueOnce(false);
        } else {
          vi.spyOn(repo, "start").mockReturnValueOnce(false);
          vi.spyOn(repo, "cancel").mockReturnValueOnce(false);
        }
        return Promise.resolve(reply(tool, "tool_calls", initial, true));
      });
      const result = await runLeaf();
      expect(result).toMatchObject({
        status: "error",
        tokensIn: 10,
        tokensOut: 4,
        cacheReadTokens: 2,
        usageUncertain: admitted,
      });
      expect(result.output).toContain("CAPACITY_CLEANUP_FAILED");
      expect(sessions.usage("leaf")).toMatchObject({
        ...confirmed,
        apiCallCount: admitted ? 2 : 1,
      });
      expect(post).toHaveBeenCalledTimes(admitted ? 2 : 1);
    },
  );

  it.each([undefined, sse({ error: { code: 429 } })])(
    "o reset na terceira chamada conserva os dois lotes anteriores %#",
    async (body) => {
      const { post, runLeaf, sessions, dispatch } = fixture();
      post
        .mockResolvedValueOnce(reply(tool, "tool_calls", initial, true))
        .mockResolvedValueOnce(reply(tool, "tool_calls", initial, true))
        .mockRejectedValueOnce(reset(body));
      const result = await runLeaf();
      expect(result).toMatchObject({
        status: "error",
        tokensIn: 20,
        tokensOut: 8,
        cacheReadTokens: 4,
        usageUncertain: true,
      });
      expect(sessions.usage("leaf")).toMatchObject({
        inputTokens: 20,
        outputTokens: 8,
        cacheReadTokens: 4,
        apiCallCount: 3,
      });
      expect(dispatch).toHaveBeenCalledTimes(2);
      expect(post).toHaveBeenCalledTimes(3);
    },
  );

  it("uma falha antes da primeira admissão não vira consumo", async () => {
    const { client, post, runTurn, sessions, deny } = fixture();
    deny();
    const error = await runTurn(new ChatCompletionsModel(client, false));
    expect(error.apiCalls).toBe(0);
    expect(error.usageTotal).toBeNull();
    expect(sessions.usage("turn")).toMatchObject({ apiCallCount: 0 });
    expect(post).not.toHaveBeenCalled();
  });

  it("uma folha sem medição alguma continua incerta, sem estimar tokens", async () => {
    const { post, runLeaf } = fixture();
    post.mockRejectedValueOnce(reset());
    const result = await runLeaf();
    expect(result).toMatchObject({
      status: "error",
      tokensIn: 0,
      tokensOut: 0,
      usageUncertain: true,
    });
    expect(result.partial).toBeUndefined();
    expect(post).toHaveBeenCalledOnce();
  });

  it("um turno completo acumula duas medições sem repetir o uso da ferramenta", async () => {
    const { post, runLeaf, sessions } = fixture();
    post.mockResolvedValueOnce(reply(tool, "tool_calls", initial, true));
    const result = await runLeaf();
    expect(result).toMatchObject({
      status: "complete",
      tokensIn: 20,
      tokensOut: 8,
      cacheReadTokens: 4,
      usageUncertain: false,
    });
    expect(sessions.usage("leaf")).toMatchObject({
      inputTokens: 20,
      outputTokens: 8,
      cacheReadTokens: 4,
      apiCallCount: 2,
    });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("não infere Chat pelos bytes ou pelo nome do provedor em outro transporte", async () => {
    const { runTurn, sessions } = fixture();
    const cause = reset(sse({ usage: initial }));
    const error = await runTurn({ complete: () => Promise.reject(cause), close: () => {} });
    expect(error.cause).toBe(cause);
    expect(error.usageTotal).toBeNull();
    expect(sessions.usage("turn")).toMatchObject({ apiCallCount: 0 });
  });
});
