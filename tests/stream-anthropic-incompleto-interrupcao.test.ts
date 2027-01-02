import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  AnthropicMessagesModel,
  ConversationRuntime,
  SqliteConversationRepository,
} from "../src/conversation/index.js";
import { openStateDatabase, SessionRepository } from "../src/state/index.js";
import { ResponseTooLargeError } from "../src/transports/errors.js";
import {
  AnthropicMessagesClient,
  AnthropicMessagesTransport,
  NativeChatHttpPort,
  type ChatHttpPort,
} from "../src/transports/index.js";

const secret = "CORPO_PRIVADO_ANTHROPIC";
const stream = (...events: unknown[]) =>
  events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join("");
const initial = (input: number) => ({
  type: "message_start",
  message: {
    usage: {
      input_tokens: input,
      output_tokens: 1,
      cache_read_input_tokens: 2,
      cache_creation_input_tokens: 3,
    },
  },
});
const finish = (stop_reason = "end_turn", output_tokens = 4) => ({
  type: "message_delta",
  delta: { stop_reason },
  usage: { output_tokens },
});
const tool = (index: number) => ({
  type: "content_block_start",
  index,
  content_block: { type: "tool_use", id: "call-" + String(index), name: "read_file", input: {} },
});
const endTool = (index: number) => ({ type: "content_block_stop", index });
const stop = { type: "message_stop" };
const usage = { inputTokens: 12, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 3 };
const partial = stream(
  initial(12),
  {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: secret },
  },
  finish(),
);
const pending = stream(finish("end_turn", 99)).trimEnd();
const prefix = partial + pending;

function conversation({
  http,
  baseUrl = "http://127.0.0.1:1",
  timeoutMs,
  maxResponseBytes,
  streaming = true,
}: {
  http?: ChatHttpPort;
  baseUrl?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  streaming?: boolean;
}) {
  const db = openStateDatabase(":memory:", { journalMode: (_, mode) => mode });
  onTestFinished(() => {
    db.close();
  });
  const repository = new SqliteConversationRepository(
    new SessionRepository(db.database, () => 1000, db.ftsEnabled),
  );
  repository.createSession({ id: "fixture", systemPrompt: "sys", model: "m", cwd: "/tmp" });
  const dispatcher = {
    dispatch: vi.fn(() => Promise.resolve({ role: "tool", content: "feito" })),
  };
  const client = new AnthropicMessagesClient({
    baseUrl,
    apiKey: "fixture",
    transport: new AnthropicMessagesTransport(),
    ...(http === undefined ? {} : { http }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(maxResponseBytes === undefined ? {} : { maxResponseBytes }),
  });
  const runtime = new ConversationRuntime({
    repository,
    transport: new AnthropicMessagesModel(client, streaming),
    toolDispatcher: dispatcher,
    promptSnapshot: () => "sys",
    idSource: () => "fixture",
    clock: () => 1000,
    maxIterations: 3,
  });
  const onDelta = vi.fn();
  const run = () =>
    runtime
      .runTurn({
        input: "Examine a situação",
        provider: "anthropic",
        model: "m",
        cwd: "/tmp",
        signal: new AbortController().signal,
        sessionId: "fixture",
        onDelta,
      })
      .catch((cause: unknown) => cause);
  return { run, repository, dispatcher, onDelta };
}

async function serve(respond: (response: ServerResponse) => void) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    request.resume();
    request.once("end", () => {
      respond(response);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("servidor local sem porta");
  return { requests, baseUrl: "http://127.0.0.1:" + String(address.port) };
}

it.each(["chunked", "content-length", "timeout", "limite"] as const)(
  "preserva o erro da leitura nativa e o uso do evento completo (%s)",
  async (kind) => {
    const { requests, baseUrl } = await serve((response) => {
      response.writeHead(200, {
        "content-type": "text/event-stream",
        ...(kind === "content-length" ? { "content-length": Buffer.byteLength(prefix) + 8 } : {}),
      });
      if (kind === "limite") response.end(prefix + "\n\n");
      else
        response.write(prefix, () => {
          if (kind !== "timeout") setTimeout(() => response.destroy(), 20);
        });
    });
    const { run, repository, dispatcher, onDelta } = conversation({
      baseUrl,
      timeoutMs: 300,
      ...(kind === "limite" ? { maxResponseBytes: Buffer.byteLength(prefix) } : {}),
    });
    const cause = await run();
    const message =
      kind === "timeout" ? "REQUEST_TIMEOUT" : kind === "limite" ? "RESPONSE_TOO_LARGE" : "aborted";
    expect(cause).toMatchObject({ usageTotal: usage, apiCalls: 1 });
    expect(String(cause)).toContain(kind === "chunked" ? "incomplete chunked read" : message);
    if (kind === "limite")
      expect(cause).toMatchObject({ cause: expect.any(ResponseTooLargeError) as unknown });
    expect(String(cause) + JSON.stringify(cause)).not.toContain(secret);
    expect(onDelta).not.toHaveBeenCalled();
    expect(dispatcher.dispatch).not.toHaveBeenCalled();
    expect(requests).toEqual(["/v1/messages"]);
    expect(repository.summary("fixture")).toMatchObject({ ...usage, apiCallCount: 1 });
    expect(repository.loadMessages("fixture")).toEqual([]);
  },
);

it("o corte conserva somente a medição de eventos com nome e tipo coerentes", async () => {
  const mismatched =
    "event: ping\n" +
    stream({
      ...finish("end_turn", 99),
      usage: { input_tokens: 99, output_tokens: 99 },
    });
  const { requests, baseUrl } = await serve((response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(partial + mismatched, () => {
      setTimeout(() => response.destroy(), 20);
    });
  });
  const { run, repository, dispatcher, onDelta } = conversation({ baseUrl });
  const cause = await run();
  expect(String(cause)).toContain("incomplete chunked read");
  expect(cause).toMatchObject({ usageTotal: usage, apiCalls: 1 });
  expect(repository.summary("fixture")).toMatchObject({ ...usage, apiCallCount: 1 });
  expect(repository.loadMessages("fixture")).toEqual([]);
  expect(onDelta).not.toHaveBeenCalled();
  expect(dispatcher.dispatch).not.toHaveBeenCalled();
  expect(requests).toEqual(["/v1/messages"]);
});

it("a queda após envelope JSON completo conta o uso sem aceitar o resultado", async () => {
  const payload = JSON.stringify({
    type: "message",
    stop_reason: "end_turn",
    content: [{ type: "text", text: secret }],
    usage: { input_tokens: 12, output_tokens: 4 },
  });
  const { requests, baseUrl } = await serve((response) => {
    response.writeHead(200, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(payload) + 1,
    });
    response.write(payload, () => {
      setTimeout(() => response.destroy(), 20);
    });
  });
  const { run, repository, dispatcher } = conversation({ baseUrl, streaming: false });
  const cause = await run();
  expect(cause).toMatchObject({ usageTotal: { inputTokens: 12, outputTokens: 4 }, apiCalls: 1 });
  expect(String(cause)).toContain("aborted");
  expect(String(cause) + JSON.stringify(cause)).not.toContain(secret);
  expect(dispatcher.dispatch).not.toHaveBeenCalled();
  expect(requests).toEqual(["/v1/messages"]);
  expect(repository.loadMessages("fixture")).toEqual([]);
});

it("a leitura fetch concorrente conserva o erro imutável e a medição de cada fluxo", async () => {
  const interruption = Object.freeze(new Error("fixture interrompeu a leitura"));
  const fetcherFor = (input: number) =>
    vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(Buffer.from(stream(initial(input), finish()) + pending));
            },
            pull(controller) {
              controller.error(interruption);
            },
          }),
          { status: 200 },
        ),
      ),
    );
  const firstFetch = fetcherFor(12);
  const secondFetch = fetcherFor(20);
  const first = conversation({ http: new NativeChatHttpPort(firstFetch) });
  const second = conversation({ http: new NativeChatHttpPort(secondFetch) });
  const results = await Promise.all([first.run(), second.run()]);
  for (const [index, inputTokens] of [12, 20].entries()) {
    expect(results[index]).toMatchObject({ usageTotal: { ...usage, inputTokens }, apiCalls: 1 });
    expect((results[index] as Error).cause).toBe(interruption);
  }
  expect(first.repository.summary("fixture")).toMatchObject({ ...usage, apiCallCount: 1 });
  expect(second.repository.summary("fixture")).toMatchObject({
    ...usage,
    inputTokens: 20,
    apiCallCount: 1,
  });
  expect(firstFetch).toHaveBeenCalledOnce();
  expect(secondFetch).toHaveBeenCalledOnce();
});

it.each([true, false])(
  "preserva a ação e o consumo anteriores e recusa todo o lote inválido (medição=%s)",
  async (reported) => {
    const first = stream(initial(12), tool(0), endTool(0), finish("tool_use"), stop);
    const second = stream(
      ...(reported ? [initial(12)] : []),
      tool(0),
      endTool(0),
      tool(1),
      {
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"path":' },
      },
      endTool(1),
      {
        type: "message_delta",
        delta: { stop_reason: "tool_use" },
        ...(reported ? { usage: { output_tokens: 4 } } : {}),
      },
      stop,
    );
    const response = (body: string) => ({
      status: 200,
      body: Buffer.from(body),
      headers: new Headers(),
    });
    const post = vi
      .fn<ChatHttpPort["post"]>()
      .mockResolvedValueOnce(response(first))
      .mockResolvedValueOnce(response(second));
    const { run, repository, dispatcher } = conversation({ http: { post } });
    const cause = await run();
    expect(String(cause)).toContain("ANTHROPIC_INVALID_TOOL_CALL");
    const expected = {
      inputTokens: reported ? 24 : 12,
      outputTokens: reported ? 8 : 4,
      cacheReadTokens: reported ? 4 : 2,
      cacheWriteTokens: reported ? 6 : 3,
    };
    expect(cause).toMatchObject({
      usageTotal: { ...expected, ...(reported ? {} : { incomplete: true }) },
      apiCalls: 2,
    });
    expect(repository.summary("fixture")).toMatchObject({ ...expected, apiCallCount: 2 });
    expect(repository.loadMessages("fixture")).toEqual([]);
    expect(post).toHaveBeenCalledTimes(2);
    expect(dispatcher.dispatch).toHaveBeenCalledOnce();
  },
);
