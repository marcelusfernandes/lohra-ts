import { once } from "node:events";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";

import { assert, describe, expect, it, onTestFinished, vi } from "vitest";

import { runCli } from "../src/cli.js";
import { ClientPool } from "../src/agent/client-pool.js";
import { runChat } from "../src/commands/chat.js";
import { ChatEffectAdvice } from "../src/commands/chat-effect-advice.js";
import {
  ChatCompletionsModel,
  CompactionFailedError,
  ConversationRuntime,
  ConversationTurnFailedError,
  SqliteConversationRepository,
  type ModelTransport,
} from "../src/conversation/index.js";
import { createChildRunner } from "../src/orchestration/child-runner.js";
import { chatProgress, trackChatAttempt, type ModelRequest } from "../src/conversation/types.js";
import { getProviderProfile } from "../src/providers/index.js";
import { CapacityRepository } from "../src/state/capacity-repository.js";
import { openStateDatabase, SessionRepository, stateDatabasePath } from "../src/state/index.js";
import {
  ChatCompletionsClient,
  ChatCompletionsTransport,
  NativeChatHttpPort,
  type ChatHttpPort,
  type ChatHttpRequest,
} from "../src/transports/index.js";

const initial = {
  prompt_tokens: 12,
  prompt_tokens_details: { cached_tokens: 2 },
  completion_tokens: 4,
};
const confirmed = { inputTokens: 10, cacheReadTokens: 2, outputTokens: 4 };
const twoCalls = { inputTokens: 20, cacheReadTokens: 4, outputTokens: 8 };
function leafUsage(usage: typeof confirmed, usageUncertain: boolean) {
  const { inputTokens: tokensIn, outputTokens: tokensOut, cacheReadTokens } = usage;
  return { tokensIn, tokensOut, cacheReadTokens, usageUncertain };
}
const tool = {
  tool_calls: [
    { index: 0, id: "call", function: { name: "read_file", arguments: '{"path":"a"}' } },
  ],
};
const sse = (value: unknown) => "data: " + JSON.stringify(value) + "\n\n";

function reply(message: object, reason: string, stream = true) {
  const envelope = {
    choices: [{ [stream ? "delta" : "message"]: message, finish_reason: reason }],
    usage: initial,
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
  const post = vi.fn<ChatHttpPort["post"]>((request) => {
    expect(Object.getOwnPropertySymbols(request)).toEqual([]);
    expect(request.body).not.toMatch(/chatAttempt|chatProgress|canStart|segredo-local/u);
    return Promise.resolve(reply({ content: "ok" }, "stop"));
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
  const deny = () => {
    allowed = false;
  };
  return { repo, repository, client, sessions, post, dispatch, runLeaf, runTurn, deny };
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
      post.mockResolvedValueOnce(reply(tool, "tool_calls")).mockRejectedValueOnce(reset(body));
      const result = await runLeaf();
      const usage = { inputTokens: tokensIn, outputTokens: tokensOut, cacheReadTokens: 2 };
      expect(result).toMatchObject({
        status: "error",
        errorKind: "route_fault",
        ...leafUsage(usage, usageUncertain),
      });
      expect(result.partial).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain("corpo-privado");
      expect(sessions.usage("leaf")).toMatchObject({ ...usage, apiCallCount: 2 });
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
          response.end(reply(tool, "tool_calls").body);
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
      post.mockResolvedValueOnce(reply(tool, "tool_calls", stream)).mockRejectedValueOnce(cause);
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
      return Promise.resolve(reply(tool, "tool_calls"));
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
        return Promise.resolve(reply(tool, "tool_calls"));
      });
      const result = await runLeaf();
      const apiCallCount = admitted ? 2 : 1;
      expect(result).toMatchObject({ status: "error", ...leafUsage(confirmed, admitted) });
      expect(result.output).toContain("CAPACITY_CLEANUP_FAILED");
      expect(sessions.usage("leaf")).toMatchObject({ ...confirmed, apiCallCount });
      expect(post).toHaveBeenCalledTimes(apiCallCount);
    },
  );

  it.each([undefined, sse({ error: { code: 429 } })])(
    "o reset na terceira chamada conserva os dois lotes anteriores %#",
    async (body) => {
      const { post, runLeaf, sessions, dispatch } = fixture();
      post
        .mockResolvedValueOnce(reply(tool, "tool_calls"))
        .mockResolvedValueOnce(reply(tool, "tool_calls"))
        .mockRejectedValueOnce(reset(body));
      const result = await runLeaf();
      expect(result).toMatchObject({ status: "error", ...leafUsage(twoCalls, true) });
      expect(sessions.usage("leaf")).toMatchObject({ ...twoCalls, apiCallCount: 3 });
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
    post.mockResolvedValueOnce(reply(tool, "tool_calls"));
    const result = await runLeaf();
    expect(result).toMatchObject({ status: "complete", ...leafUsage(twoCalls, false) });
    expect(sessions.usage("leaf")).toMatchObject({ ...twoCalls, apiCallCount: 2 });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("a cópia observável do pedido não leva o canal privado da chamada", async () => {
    const { runTurn } = fixture();
    let symbols: symbol[] | undefined;
    await runTurn({
      complete: (request) => {
        symbols = Object.getOwnPropertySymbols({ ...request });
        return Promise.reject(reset());
      },
      close: () => {},
    });
    expect(symbols).toEqual([]);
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

const measured = { prompt_tokens: 12, completion_tokens: 4 };
const remote = { code: 429, message: "segredo-remoto" };
function ok(body: string) {
  return { status: 200, headers: new Headers(), body: Buffer.from(body) };
}

function pendingBody(body: string) {
  const http = new NativeChatHttpPort(() =>
    Promise.resolve(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(body));
          },
        }),
      ),
    ),
  );
  return (request: ChatHttpRequest) => http.post({ ...request, timeoutMs: 25 });
}

describe("consumo anterior à proteção de erros no chat (#1237)", () => {
  it.each([
    ["escrita e erro", true, "error", 24n, 8n],
    ["escrita e erro JSON", true, "json", 24n, 8n],
    ["escrita e queda após JSON inteiro", true, "json-reset", 24n, 8n],
    ["escrita e queda após JSON incompleto", true, "json-cut", 12n, 4n],
    ["escrita e reset", true, "reset", 24n, 8n],
    ["escrita e corte", true, "cut", 24n, 8n],
    ["escrita e medição parcial", true, "partial", 12n, 9n],
    ["escrita e falha sem uso", true, "absent", 12n, 4n],
    ["leitura e erro", false, "error", 24n, 8n],
    ["leitura e reset", false, "reset", 24n, 8n],
  ] as const)("%s", async (_, write, mode, input, output) => {
    const root = mkdtempSync(join(tmpdir(), "lohra-uso-protegido-"));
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
    writeFileSync(join(root, "entrada.txt"), "42");
    const json = mode.startsWith("json");
    const call = {
      index: 0,
      id: "efeito",
      type: "function",
      function: {
        name: write ? "write_file" : "read_file",
        arguments: JSON.stringify(
          write ? { path: "saida.txt", content: "42" } : { path: "entrada.txt" },
        ),
      },
    };
    const first = {
      usage: measured,
      choices: [
        { [json ? "message" : "delta"]: { tool_calls: [call] }, finish_reason: "tool_calls" },
      ],
    };
    post.mockResolvedValueOnce(ok(json ? JSON.stringify(first) : sse(first)));
    const usage =
      mode === "partial" ? { completion_tokens: 5 } : mode === "absent" ? undefined : measured;
    const error = { error: remote, usage };
    const cut = sse({ usage });
    if (mode === "json-reset") post.mockRejectedValueOnce(reset(JSON.stringify(error)));
    else if (mode === "json-cut")
      post.mockRejectedValueOnce(reset(JSON.stringify(error).slice(0, -1)));
    else if (mode === "reset") post.mockRejectedValueOnce(reset(cut + 'data: {"choices":['));
    else
      post.mockResolvedValueOnce(
        ok(json ? JSON.stringify(error) : mode === "cut" ? cut : sse(error)),
      );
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
        "Diga 42",
      ],
      {
        cwd: root,
        environment,
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      },
    );
    expect(code).toBe(1);
    expect(post).toHaveBeenCalledTimes(2);
    expect([...err, ...out].join("")).not.toContain("segredo-remoto");
    if (write) {
      expect(readFileSync(join(root, "saida.txt"), "utf8")).toBe("42");
      expect(err.join("")).toContain("CHAT_EFFECT_PROVIDER_FAILED");
    }
    const db = openStateDatabase(stateDatabasePath(environment));
    try {
      expect(db.database.prepare("SELECT 1 FROM messages WHERE role = 'assistant'").all()).toEqual(
        [],
      );
      expect(
        db.database
          .prepare("SELECT input_tokens, output_tokens, api_call_count FROM sessions")
          .get(),
      ).toEqual({
        input_tokens: input,
        output_tokens: output,
        api_call_count: 2n,
      });
    } finally {
      db.close();
    }
    if (json)
      expect(JSON.parse(out.join(""))).toMatchObject({
        completed: false,
        output: null,
        delivery_status: "failed",
        api_calls: 2,
        usage_total: { input_tokens: Number(input), output_tokens: Number(output) },
      });
  });
});

describe("consumo com aviso de saldo depois de escrita (#1237)", () => {
  it.each(
    (["ok", "erro", "queda"] as const).flatMap((mode) =>
      [true, false].flatMap((limited) => [true, false].map((watch) => ({ mode, limited, watch }))),
    ),
  )("$mode com limite=$limited e Watch=$watch", async ({ mode, limited, watch }) => {
    const root = mkdtempSync(join(tmpdir(), "lohra-uso-saldo-"));
    const environment = {
      HOME: root,
      LOHRA_HOME: join(root, ".lohra"),
      LOHRA_PROVIDER_BASE_URL: "http://127.0.0.1:1/v1",
      OPENROUTER_API_KEY: "fixture",
      LOHRA_WATCH: watch ? "1" : "0",
    };
    const artifact = "saida.txt";
    const content = "42";
    const contract = join(root, "aceite.json");
    writeFileSync(
      contract,
      JSON.stringify({
        artifact,
        sha256: createHash("sha256").update(content).digest("hex"),
        ...(limited ? { effect_limit: 3 } : {}),
      }),
    );
    const post = vi.spyOn(NativeChatHttpPort.prototype, "post");
    onTestFinished(() => {
      post.mockRestore();
      rmSync(root, { recursive: true, force: true });
    });
    const call = {
      id: "w1",
      type: "function",
      function: { name: "write_file", arguments: JSON.stringify({ path: artifact, content }) },
    };
    const first = {
      usage: { prompt_tokens: 12, completion_tokens: 4 },
      choices: [{ message: { tool_calls: [call] }, finish_reason: "tool_calls" }],
    };
    const second = JSON.stringify({
      usage: { prompt_tokens: 17, completion_tokens: 6 },
      ...(mode === "erro"
        ? { error: remote }
        : { choices: [{ message: { content }, finish_reason: "stop" }] }),
    });
    post
      .mockRejectedValue(new Error("pedido inesperado"))
      .mockResolvedValueOnce(ok(JSON.stringify(first)));
    if (mode === "queda") post.mockRejectedValueOnce(reset(second));
    else post.mockResolvedValueOnce(ok(second));
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(
      [
        "chat",
        "--provider",
        "openrouter",
        "--model",
        "m",
        "--no-input",
        "--json",
        "--verify",
        contract,
        "Diga 42 em saida.txt",
      ],
      {
        cwd: root,
        environment,
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      },
    );
    const success = mode === "ok";
    expect(code).toBe(success ? 0 : 1);
    expect(post).toHaveBeenCalledTimes(2);
    const bodies = post.mock.calls.map(([request]) => request.body);
    expect(bodies.map((body) => /Effects remaining: (\d+)/u.exec(body)?.[1])).toEqual(
      limited ? ["3", "2"] : [undefined, undefined],
    );
    expect(bodies.join("")).not.toMatch(/chatProgress|failureUsage|chatAttempt/u);
    expect(out.join("") + err.join("")).not.toContain("segredo-remoto");
    expect(readFileSync(join(root, artifact), "utf8")).toBe(content);
    expect.soft(JSON.parse(out.join(""))).toMatchObject({
      completed: success,
      delivery_status: success ? "validated" : "failed",
      error: success ? null : (expect.stringContaining("CHAT_EFFECT_PROVIDER_FAILED") as unknown),
      api_calls: 2,
      tool_calls: [{ name: "write_file" }],
      usage_total: { input_tokens: 29, output_tokens: 10 },
    });
    const db = openStateDatabase(stateDatabasePath(environment));
    try {
      expect(
        db.database.prepare("SELECT role FROM messages WHERE role = 'assistant'").all(),
      ).toHaveLength(success ? 2 : 0);
      const effects = db.database.prepare("SELECT pending, receipt FROM chat_effects").all();
      if (success) expect(effects).toEqual([]);
      else
        expect(effects).toEqual([
          { pending: expect.any(String) as unknown, receipt: expect.any(String) as unknown },
        ]);
      expect(
        db.database
          .prepare("SELECT input_tokens, output_tokens, api_call_count FROM sessions")
          .all(),
      ).toEqual([{ input_tokens: 29n, output_tokens: 10n, api_call_count: 2n }]);
    } finally {
      db.close();
    }
  });

  it("encaminha somente o registro privado da tentativa ao atualizar o aviso", async () => {
    const effect = new ChatEffectAdvice();
    const claim = effect.claim(
      { claim: () => ({ token: [], overlay: null }), ack: () => {}, publishFailure: () => {} },
      "pedido",
      "aviso",
      3,
    )("turn");
    const hidden = Symbol("outro dado privado");
    const advised = [1, 2].map((used) => {
      const request: ModelRequest = {
        system: "sys",
        messages: [{ role: "user", content: "pedido\n\n" + (claim.overlay ?? "") }],
        model: "m",
        temperature: null,
        effort: null,
        maxTokens: null,
        tools: [],
        signal: new AbortController().signal,
      };
      Object.defineProperty(request, hidden, { value: "privado" });
      const attempt = trackChatAttempt(request);
      effect.prepare(used);
      const copy = effect.forRequest(request);
      expect(copy.messages[0]?.content).toBe(
        "pedido\n\naviso Effects remaining: " + String(3 - used) + ".",
      );
      expect(request.messages[0]?.content).toContain("remaining: 3.");
      expect(copy.signal).toBe(request.signal);
      expect(copy[chatProgress]).toBe(attempt);
      expect(Object.getOwnPropertySymbols(copy)).toEqual([chatProgress]);
      expect(Object.getOwnPropertySymbols({ ...copy })).toEqual([]);
      expect(effect.forRequest(request)).toBe(request);
      return { copy, attempt };
    });
    expect(advised[0]?.attempt).not.toBe(advised[1]?.attempt);
    const { client, post, deny } = fixture();
    deny();
    const model = new ChatCompletionsModel(client);
    await Promise.all(
      advised.map(async ({ copy, attempt }) => {
        await expect(model.complete(copy)).rejects.toMatchObject({ message: "CAPACITY_DENIED" });
        expect(attempt).toEqual({ submitted: false, failureUsage: null });
      }),
    );
    expect(post).not.toHaveBeenCalled();
  });
});

describe("resumo do próprio modelo rejeitado (#1237)", () => {
  it("inclui a medição do resumo rejeitado no JSON do chat", async () => {
    const root = mkdtempSync(join(tmpdir(), "lohra-uso-resumo-"));
    const home = join(root, ".lohra");
    // Isole a conversão do erro já contabilizado em resposta para o chamador.
    const failure = new CompactionFailedError("sessao", new Error("resumo"), {
      apiCalls: 1,
      chatSubmitted: true,
      toolCalls: [],
      usageTotal: { ...confirmed, cacheWriteTokens: 0, reasoningTokens: 0 },
    });
    const turn = vi.spyOn(ConversationRuntime.prototype, "runTurn").mockRejectedValueOnce(failure);
    onTestFinished(() => {
      turn.mockRestore();
      rmSync(root, { recursive: true, force: true });
    });
    const result = await runChat({
      input: "Confira o pedido",
      flags: new Map<string, string | true>([
        ["--provider", "ollama"],
        ["--model", "m"],
        ["--json", true],
        ["--no-input", true],
        ["--no-tools", true],
      ]),
      environment: { HOME: root, LOHRA_HOME: home },
      home,
      codexHome: join(root, ".codex"),
      cwd: root,
    });
    expect(turn).toHaveBeenCalledOnce();
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      completed: false,
      error: failure.message,
      api_calls: 1,
      usage_total: { input_tokens: 10, cache_read_tokens: 2, output_tokens: 4 },
    });
  });

  it.each(["error", "reset", "cut", "json", "partial", "aux", "timeout"] as const)(
    "preserva causa e medição ao interromper por %s",
    async (mode) => {
      const { repository, client, post, sessions } = fixture();
      const sessionId = "parent";
      for (let i = 0; i < 20; i++)
        for (const role of ["user", "assistant"])
          sessions.appendMessage(sessionId, { role, content: "d".repeat(1000) });
      const history = sessions.loadMessages(sessionId);
      const compact = vi.spyOn(repository, "compactHistory");
      const commit = vi.spyOn(repository, "commitUsage");
      const usage = mode === "partial" ? { completion_tokens: 4 } : measured;
      const failure = { usage, error: remote };
      const broken = reset(sse({ usage }) + 'data: {"choices":[');
      if (mode === "reset") post.mockRejectedValueOnce(broken);
      else if (mode === "timeout") post.mockImplementationOnce(pendingBody(sse(failure)));
      else
        post.mockResolvedValueOnce(
          ok(
            mode === "json"
              ? JSON.stringify(failure)
              : mode === "cut"
                ? sse({ usage })
                : sse(failure),
          ),
        );
      const runtime = new ConversationRuntime({
        repository,
        transport: new ChatCompletionsModel(client, mode !== "json"),
        promptSnapshot: () => "sys",
        clock: () => 1000,
        idSource: () => "turn",
        environment: { LOHRA_CONTEXT_WINDOW: "2000" },
        minKeepMessages: 2,
        ...(mode === "aux" ? { summarize: () => Promise.reject(new Error("aux")) } : {}),
      });
      const error: unknown = await runtime
        .runTurn({ sessionId, input: "teste", provider: "openai", model: "m", cwd: "/tmp" })
        .catch((e: unknown) => e);
      assert.instanceOf(error, Error);
      expect(error).toMatchObject({ code: "COMPACTION_FAILED" });
      if (mode === "reset") expect(error.cause).toBe(broken);
      else if (mode === "timeout")
        expect(error.cause).toMatchObject({ message: "REQUEST_TIMEOUT" });
      else if (mode === "error")
        expect(error.cause).toMatchObject({
          code: "CHAT_COMPLETIONS_ERROR",
          usage: { inputTokens: 12, outputTokens: 4 },
        });
      expect(compact).not.toHaveBeenCalled();
      expect(sessions.loadMessages(sessionId)).toEqual(history);
      expect(post).toHaveBeenCalledOnce();
      const totals = { inputTokens: mode === "partial" ? 0 : 12, outputTokens: 4 };
      expect(error).toMatchObject({
        apiCalls: 1,
        usageTotal: { ...totals, ...(mode === "partial" ? { incomplete: true } : {}) },
      });
      expect(sessions.usage(sessionId)).toMatchObject({ apiCallCount: 1, ...totals });
      expect(commit).toHaveBeenCalledOnce();
    },
  );
});

describe("falha de resumo na folha (#1237)", () => {
  it.each([
    { partial: false, timeout: false },
    { partial: true, timeout: false },
    { partial: false, timeout: true },
  ])(
    "informa o uso e o grau de certeza com medição parcial=$partial e prazo=$timeout",
    async ({ partial, timeout }) => {
      const { repository, sessions, post, runLeaf, dispatch } = fixture();
      repository.createSession({ id: "leaf", systemPrompt: "sys", model: "m", cwd: "/tmp" });
      for (let i = 0; i < 20; i++)
        for (const role of ["user", "assistant"])
          sessions.appendMessage("leaf", { role, content: "d".repeat(1000) });
      const before = sessions.loadMessages("leaf");
      vi.stubEnv("LOHRA_CONTEXT_WINDOW", "2000");
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const usage = partial ? { completion_tokens: 4 } : initial;
      const body = sse({ error: remote, usage });
      if (timeout) post.mockImplementationOnce(pendingBody(body));
      else post.mockResolvedValueOnce(ok(body));
      const result = await runLeaf();
      const totals = partial ? { inputTokens: 0, cacheReadTokens: 0, outputTokens: 4 } : confirmed;
      expect(post).toHaveBeenCalledOnce();
      expect(dispatch).not.toHaveBeenCalled();
      expect(sessions.loadMessages("leaf")).toEqual(before);
      expect(sessions.usage("leaf")).toMatchObject({ ...totals, apiCallCount: 1 });
      expect(result).toMatchObject({ status: "error", ...leafUsage(totals, partial) });
      expect(JSON.stringify(result)).not.toContain("segredo-remoto");
    },
  );
});
