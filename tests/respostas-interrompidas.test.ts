import { describe, expect, it, onTestFinished } from "vitest";
import {
  ConversationRuntime,
  ResponsesModel,
  SqliteConversationRepository,
  successEnvelope,
} from "../src/conversation/index.js";
import { openStateDatabase, SessionRepository } from "../src/state/index.js";
import {
  emptyPartialStream,
  ProviderCallFailed,
  ResponsesClient,
  ResponsesTransport,
  StreamAbortedError,
  type ChatHttpPort,
} from "../src/transports/index.js";

const call = {
  type: "function_call",
  call_id: "descartada",
  name: "escrever",
  arguments: '{"texto":"privado"}',
};
const thought = {
  type: "reasoning",
  encrypted_content: "sigiloso",
  summary: [{ type: "summary_text", text: "ideia" }],
};
const message = { type: "message", content: [{ type: "output_text", text: "trecho" }] };
const usage = { input_tokens: 12, output_tokens: 3, input_tokens_details: { cached_tokens: 2 } };
const measured = { inputTokens: 10, outputTokens: 3, cacheReadTokens: 2 };
const output = [message, thought, call];
const delta = { type: "response.output_text.delta", delta: "trecho" };
const done = (item: unknown) => ({ type: "response.output_item.done", item });
const completed = (items: unknown[]) => ({
  type: "response.completed",
  response: { status: "completed", output: items, usage },
});
const incomplete = { type: "response.incomplete", response: { output, usage } };
const stopped = { finishReason: "length", toolCalls: [], usage: measured };

function sse(...frames: unknown[]) {
  return Buffer.from(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""));
}

function client(http: ChatHttpPort) {
  return new ResponsesClient({
    baseUrl: "https://example.invalid",
    token: "fake",
    transport: new ResponsesTransport(),
    http,
  });
}

function queue(...bodies: Uint8Array[]) {
  const posts: string[] = [];
  const http: ChatHttpPort = {
    post(request) {
      const body = bodies[posts.length];
      posts.push(request.body);
      if (body === undefined) throw new Error("POST inesperado");
      return Promise.resolve({ status: 200, headers: new Headers(), body });
    },
  };
  return { posts, transport: client(http), http };
}

describe("ResponsesTransport", () => {
  it("o corte prevalece sobre uma função válida sem apagar a medição", () => {
    const adapter = new ResponsesTransport();
    expect(adapter.normalizeResponse({ status: "incomplete", output, usage })).toMatchObject({
      ...stopped,
      content: "trecho",
      reasoning: "ideia",
      providerData: null,
    });
    expect(adapter.normalizeResponse({ status: "completed", output, usage })).toMatchObject({
      finishReason: "tool_calls",
      toolCalls: [{ id: call.call_id, name: call.name, arguments: call.arguments }],
      providerData: { reasoning_items: [thought] },
    });
  });
});

describe("ResponsesClient", () => {
  it.each([
    ["sem status", [incomplete]],
    ["com status", [{ ...incomplete, response: { ...incomplete.response, status: "incomplete" } }]],
    [
      "status contraditório",
      [{ type: "response.incomplete", response: completed(output).response }],
    ],
    ["itens acumulados", [done(call), { type: "response.incomplete", response: { usage } }]],
    [
      "completed com corte",
      [{ type: "response.completed", response: { status: "incomplete", output, usage } }],
    ],
    [
      "detalhes de corte",
      [
        {
          type: "response.completed",
          response: {
            ...completed(output).response,
            incomplete_details: { reason: "max_output_tokens" },
          },
        },
      ],
    ],
    [
      "corte no item apesar do lote final",
      [done({ ...call, status: "incomplete" }), completed(output)],
    ],
    ["item incompleto no lote", [completed([call, { ...message, status: "incomplete" }])]],
    ["item incompleto no fallback", [done({ ...call, status: "incomplete" }), completed([])]],
  ] as const)("impede despacho e conserva usage em %s", async (_, frames) => {
    const { transport } = queue(sse(...frames));
    await expect(transport.create({})).resolves.toMatchObject(stopped);
  });

  it.each([
    ["corpo vazio", sse()],
    ["só delta", sse(delta)],
    ["só item pronto", sse(done(call))],
    ["só sentinela", Buffer.from("data: [DONE]\n\n")],
    ["envelope ausente", sse(done(call), { type: "response.completed" })],
    [
      "status inválido",
      sse(done(call), { type: "response.completed", response: { status: "privado" } }),
    ],
    [
      "status de falha",
      sse({ type: "response.completed", response: { status: "failed", output } }),
    ],
    [
      "erro no sucesso",
      sse({
        type: "response.completed",
        response: { ...completed(output).response, error: { message: "privado" } },
      }),
    ],
    ["sucesso sem status", sse({ type: "response.completed", response: { output } })],
    ["função ainda em curso", sse(completed([{ ...call, status: "in_progress" }]))],
    [
      "falha seguida de sucesso",
      sse(
        { type: "response.failed", response: { error: { message: "privado" } } },
        completed(output),
      ),
    ],
    [
      "tipo de evento e JSON incompatíveis",
      Buffer.concat([Buffer.from("event: response.incomplete\n"), sse(completed(output))]),
    ],
    ["dois sucessos", sse(completed(output), completed(output))],
    ["dois cortes", sse(incomplete, incomplete)],
    ["corte seguido de sucesso", sse(incomplete, completed(output))],
    ["sucesso seguido de corte", sse(completed(output), incomplete)],
    ["item depois do término", sse(completed([]), done(call))],
    ["delta depois do término", sse(completed(output), delta)],
    ["erro seguido de sucesso", sse({ type: "error", message: "privado" }, completed(output))],
    [
      "segundo terminal após sentinela",
      Buffer.concat([sse(completed(output)), Buffer.from("data: [DONE]\n\n"), sse(incomplete)]),
    ],
    ["JSON cortado", Buffer.from('data: {"privado":\n\n')],
  ] as const)("falha sem citar o corpo em %s", async (_, body) => {
    const { transport, posts } = queue(body);
    const error: unknown = await transport.create({}).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ProviderCallFailed);
    expect(error).toMatchObject({
      code: "RESPONSES_INVALID_STREAM",
      message: "RESPONSES_INVALID_STREAM",
    });
    expect(JSON.stringify(error)).not.toMatch(/privado|sigiloso/u);
    expect(posts).toHaveLength(1);
  });

  it("aceita texto, função, fallback e saída vazia com término válido", async () => {
    const { transport } = queue(
      Buffer.concat([
        sse(delta, done(call)),
        Buffer.from("event: response.completed\n"),
        sse(completed(output)),
        Buffer.from("data: [DONE]\n\n"),
      ]),
      sse(done(message), done(call), completed([])),
      sse(completed([])),
    );
    const text: string[] = [];
    const expected = {
      content: "trecho",
      finishReason: "tool_calls",
      toolCalls: [{ id: call.call_id }],
      usage: measured,
    };
    await expect(
      transport.stream({}, { onText: (part) => text.push(part) }),
    ).resolves.toMatchObject(expected);
    expect(text).toEqual(["trecho"]);
    await expect(transport.create({})).resolves.toMatchObject(expected);
    await expect(transport.create({})).resolves.toMatchObject({
      finishReason: "stop",
      toolCalls: [],
    });
  });

  it("mantém o erro do provedor em response.failed", async () => {
    const response = { error: { code: "bad_request", message: "boom" } };
    const { transport } = queue(sse(done(call), { type: "response.failed", response }));
    await expect(transport.create({})).rejects.toMatchObject({
      name: "ProviderCallFailed",
      code: "bad_request",
      message: "Responses API failed: bad_request boom",
      payload: response,
    });
  });

  it.each([false, true])(
    "reconstitui o parcial do cancelamento com medição=%s",
    async (terminal) => {
      const cause = new Error("USER_CANCELLED");
      const partialBody = Buffer.concat([
        sse(delta, done(thought), done(call)),
        terminal ? sse(incomplete) : Buffer.from('data: {"type":'),
      ]);
      const transport = client({
        post: () =>
          Promise.reject(new StreamAbortedError(emptyPartialStream, { cause, partialBody })),
      });
      const text: string[] = [];
      await expect(
        transport.stream({}, { onText: (part) => text.push(part) }),
      ).rejects.toMatchObject({
        name: "StreamAbortedError",
        cause,
        partial: {
          text: "trecho",
          reasoningChars: 5,
          toolArgumentChars: call.arguments.length,
          usage: terminal ? measured : null,
        },
      });
      expect(text).toEqual(["trecho"]);
    },
  );
});

function conversation(...bodies: Uint8Array[]) {
  const { http, posts } = queue(...bodies);
  const state = openStateDatabase(":memory:", { journalMode: (_, mode) => mode });
  onTestFinished(() => {
    state.close();
  });
  const effects: (string | null)[] = [];
  const runtime = () =>
    new ConversationRuntime({
      repository: new SqliteConversationRepository(
        new SessionRepository(state.database, () => 1000, state.ftsEnabled),
      ),
      transport: new ResponsesModel(client(http)),
      promptSnapshot: () => "system",
      idSource: () => "s",
      clock: () => 1000,
      toolDispatcher: {
        dispatch({ id }) {
          effects.push(id);
          return Promise.resolve({ role: "tool", tool_call_id: id, content: "gravado" });
        },
      },
    });
  return { runtime, effects, posts };
}

const turn = { input: "registre", model: "m", provider: "codex", cwd: "/tmp" };
const prior = sse(completed([{ ...call, call_id: "anterior", arguments: "{}" }]));

describe("ConversationRuntime via ResponsesModel", () => {
  it("não executa a primeira função interrompida nem consulta o modelo de novo", async () => {
    const { runtime, posts, effects } = conversation(sse(incomplete), sse(completed([message])));
    const result = await runtime().runTurn(turn);
    expect(effects).toEqual([]);
    expect(posts).toHaveLength(1);
    expect(JSON.parse(successEnvelope(result))).toMatchObject({
      completed: false,
      stop_reason: "length",
      tool_calls: [],
      api_calls: 1,
    });
  });

  it("mantém só a escrita anterior e os dois gastos, sem reenviar a função cortada na retomada", async () => {
    const { runtime, posts, effects } = conversation(
      prior,
      sse(incomplete),
      sse(completed([message])),
    );
    const result = await runtime().runTurn(turn);
    expect(effects).toEqual(["anterior"]);
    expect(posts).toHaveLength(2);
    expect(JSON.parse(successEnvelope(result))).toMatchObject({
      completed: false,
      stop_reason: "length",
      tool_calls: [{ id: "anterior", result: "gravado" }],
      api_calls: 2,
      usage_total: { input_tokens: 20, output_tokens: 6, cache_read_tokens: 4 },
    });
    await runtime().runTurn({ ...turn, sessionId: result.sessionId });
    expect(posts[2]).toContain("gravado");
    expect(posts[2]).not.toMatch(/descartada|privado|sigiloso/u);
    expect(effects).toEqual(["anterior"]);
  });

  it.each([sse(done(call)), sse(incomplete, completed(output))])(
    "preserva o efeito anterior sob erro de protocolo %#",
    async (body) => {
      const { runtime, posts, effects } = conversation(prior, body, sse(completed([message])));
      await expect(runtime().runTurn(turn)).rejects.toMatchObject({
        name: "ConversationTurnFailedError",
        message: "RESPONSES_INVALID_STREAM",
        apiCalls: 2,
        toolCalls: [{ id: "anterior", result: "gravado" }],
        usageTotal: measured,
      });
      expect(posts).toHaveLength(2);
      expect(effects).toEqual(["anterior"]);
    },
  );
});
