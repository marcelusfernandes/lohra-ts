import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { runCli } from "../src/cli.js";
import {
  ConversationRuntime,
  ResponsesModel,
  SqliteConversationRepository,
  type ModelTransport,
} from "../src/conversation/index.js";
import { CompletionService } from "../src/server/service.js";
import { openStateDatabase, SessionRepository } from "../src/state/index.js";
import {
  emptyPartialStream,
  ResponsesClient,
  ResponsesTransport,
  StreamAbortedError,
  type ChatHttpPort,
  type NormalizedResponse,
} from "../src/transports/index.js";

const marker = "PRIVADO";
const part = { type: "refusal", refusal: marker };
const refusal = { type: "message", content: [part] };
const text = { type: "message", content: [{ type: "output_text", text: "refusal" }] };
const call = {
  type: "function_call",
  name: "write_file",
  arguments: '{"x":"PRIVADO"}',
  call_id: "c1",
};
const thought = { type: "reasoning", summary: [{ text: marker }], encrypted_content: marker };
const usage = { input_tokens: 12, input_tokens_details: { cached_tokens: 2 }, output_tokens: 3 };
const measured = {
  inputTokens: 10,
  cacheReadTokens: 2,
  outputTokens: 3,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
};
const done = (item: unknown) => ({ type: "response.output_item.done", item });
const progress = (...output: unknown[]) => ({
  type: "response.in_progress",
  response: { status: "in_progress", output },
});
const completed = (...output: unknown[]) => ({
  type: "response.completed",
  response: { status: "completed", output, usage },
});
const filtered: NormalizedResponse = {
  finishReason: "content_filter",
  content: null,
  reasoning: null,
  providerData: null,
  toolCalls: [],
  usage: measured,
};

function sse(...events: unknown[]) {
  return Buffer.from(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""));
}

function client(post: ChatHttpPort["post"]) {
  return new ResponsesClient({
    baseUrl: "https://example.invalid",
    token: "fake",
    transport: new ResponsesTransport(),
    http: { post },
  });
}

function stream(...events: unknown[]) {
  const body = sse(...events);
  return client(() => Promise.resolve({ status: 200, headers: new Headers(), body }));
}

describe("recusa estruturada de Responses", () => {
  const adapter = new ResponsesTransport();

  it("descarta função, texto e replay do lote inteiro, mesmo sem texto de recusa", () => {
    for (const item of [refusal, { type: "message", content: [{ type: "refusal" }] }]) {
      expect(adapter.normalizeResponse(completed(item).response)).toEqual(filtered);
      expect(adapter.normalizeResponse(completed(call, text, thought, item).response)).toEqual(
        filtered,
      );
    }
  });

  it("não infere recusa pelo texto livre, raciocínio ou argumentos", () => {
    expect(adapter.normalizeResponse(completed(text, thought, call).response)).toMatchObject({
      finishReason: "tool_calls",
      content: "refusal",
      reasoning: marker,
      toolCalls: [{ id: call.call_id }],
      providerData: { reasoning_items: [thought] },
    });
  });

  it.each([
    ["saída final", [completed(call, refusal)]],
    ["item de uma extensão", [{ type: "vendor.progress", item: refusal }, completed(call)]],
    ["parte de uma extensão", [{ type: "vendor.progress", part }, completed(call)]],
    ["item omitido da saída final", [done(refusal), completed(call)]],
    ["saída vazia", [done(call), done(refusal), completed()]],
    ["item iniciado", [{ type: "response.output_item.added", item: refusal }, completed(call)]],
    ["parte iniciada", [{ type: "response.content_part.added", part }, completed(call)]],
    ["parte pronta", [{ type: "response.content_part.done", part }, completed(call)]],
    ["delta de recusa", [{ type: "response.refusal.delta", delta: marker }, completed(call)]],
    ["recusa pronta", [{ type: "response.refusal.done", refusal: marker }, completed(call)]],
  ] as const)("impede até a exibição de deltas do lote recusado em %s", async (_, events) => {
    const onText = vi.fn();
    const transport = stream({ type: "response.output_text.delta", delta: marker }, ...events);
    await expect(transport.stream({}, { onText })).resolves.toEqual(filtered);
    expect(onText).not.toHaveBeenCalled();
  });

  it.each([
    ["response.created", "in_progress"],
    ["response.queued", "queued"],
    ["response.in_progress", "in_progress"],
    ["vendor.progress", "in_progress"],
  ])("observa a recusa só no output de %s antes de exibir deltas", async (type, status) => {
    const delta = { type: "response.output_text.delta", delta: marker };
    const intermediate = (...output: unknown[]) => ({ type, response: { status, output } });
    const onText = vi.fn();
    for (const output of [[call, refusal], [refusal], [part]]) {
      const transport = stream(intermediate(...output), delta, completed(call));
      await expect(transport.stream({}, { onText })).resolves.toEqual(filtered);
      expect(onText).not.toHaveBeenCalled();
    }

    const normalBatch = stream(intermediate(call, text), delta, completed(call));
    await expect(normalBatch.stream({}, { onText })).resolves.toMatchObject({
      finishReason: "tool_calls",
      toolCalls: [{ id: call.call_id }],
      usage: measured,
    });
    expect(onText).toHaveBeenCalledExactlyOnceWith(marker);
  });

  it("preserva o corte mesmo se a recusa só aparece no progresso", async () => {
    const transport = stream(progress(refusal), {
      ...completed(call, text),
      type: "response.incomplete",
    });
    await expect(transport.create({})).resolves.toMatchObject({
      finishReason: "length",
      toolCalls: [],
      content: "refusal",
      usage: measured,
    });
  });

  it("preserva a precedência do corte, a medição e o texto parcial", async () => {
    const final = completed(text, call, refusal);
    for (const events of [
      [{ ...final, type: "response.incomplete" }],
      [done({ ...refusal, status: "incomplete" }), final],
      [
        {
          ...final,
          response: { ...final.response, incomplete_details: { reason: "max_output_tokens" } },
        },
      ],
    ]) {
      const deltas: string[] = [];
      const transport = stream({ type: "response.output_text.delta", delta: "trecho" }, ...events);
      await expect(transport.stream({}, { onText: (s) => deltas.push(s) })).resolves.toMatchObject({
        finishReason: "length",
        toolCalls: [],
        usage: measured,
        content: "refusal" + marker,
      });
      expect(deltas).toEqual(["trecho"]);
    }
  });

  it("não encobre um terminal ausente ou chamadas com identidade contraditória", async () => {
    for (const events of [
      [done(refusal)],
      [done(refusal), completed(call, call)],
      [progress(refusal), completed(call, call)],
      [progress({ ...refusal, id: "m" }), completed({ ...call, id: "f" })],
    ]) {
      await expect(stream(...events).create({})).rejects.toMatchObject({
        code: "RESPONSES_INVALID_STREAM",
      });
    }
  });

  it("recupera texto, medição e contagens em cancelamento com recusa", async () => {
    const partialBody = sse(
      { type: "response.output_text.delta", delta: "trecho" },
      progress(refusal),
      done(refusal),
      completed(refusal, call, thought),
    );
    const abort = new StreamAbortedError(emptyPartialStream, { partialBody });
    const transport = client(() => Promise.reject(abort));
    await expect(transport.create({})).rejects.toMatchObject({
      name: "StreamAbortedError",
      partial: {
        text: "trecho",
        usage: measured,
        reasoningChars: marker.length,
        toolArgumentChars: call.arguments.length,
      },
    });
  });
});

const turn = { input: "registre", provider: "ollama", model: "m", cwd: "/tmp" };
const tool = { name: call.name, arguments: call.arguments, id: call.call_id, providerData: null };
const normal: NormalizedResponse = { ...filtered, finishReason: "stop", content: "ok" };
const refused = { ...filtered, content: marker, reasoning: marker, providerData: { marker } };
const batch = [tool, { ...tool, id: "c2" }];

function queue(...answers: NormalizedResponse[]) {
  const complete = vi.fn(() => Promise.resolve(answers.shift() ?? normal));
  return { complete, close: vi.fn() };
}

function conversation(transport: ModelTransport) {
  const state = openStateDatabase(":memory:", { journalMode: (_, mode) => mode });
  onTestFinished(() => {
    state.close();
  });
  const repository = new SqliteConversationRepository(
    new SessionRepository(state.database, () => 1000, state.ftsEnabled),
  );
  const events: string[] = [];
  const dispatch = vi.fn(() => Promise.resolve({ role: "tool", content: "gravado" }));
  const runtime = new ConversationRuntime({
    repository,
    transport,
    toolDispatcher: { dispatch },
    promptSnapshot: () => "system",
    idSource: () => "s",
    clock: () => 1000,
    environment: { LOHRA_CONTEXT_WINDOW: "2000" },
    minKeepMessages: 2,
    eventSink: (event) => events.push(event.type),
  });
  return { runtime, repository, events, dispatch };
}

describe("runtime compartilhado", () => {
  it.each([
    ["content_filter", []],
    ["content_filter", batch],
    ["length", batch],
  ] as const)(
    "recusa %s com chamadas %j antes do despacho e do histórico",
    async (reason, calls) => {
      const transport = queue({ ...refused, finishReason: reason, toolCalls: calls });
      const { runtime, dispatch, events, repository } = conversation(transport);
      const error: unknown = await runtime.runTurn(turn).catch((cause: unknown) => cause);
      expect(dispatch).not.toHaveBeenCalled();
      expect(transport.complete).toHaveBeenCalledTimes(1);
      expect(transport.close).toHaveBeenCalledTimes(1);
      expect(error).toMatchObject({
        name: "ConversationTurnFailedError",
        code: "MODEL_CALL_FAILED",
        cause: { code: reason },
        apiCalls: 1,
        toolCalls: [],
        usageTotal: measured,
      });
      expect(JSON.stringify(error)).not.toContain(marker);
      expect(events).not.toContain("turn.completed");
      expect(events.at(-1)).toBe("turn.failed");
      expect(repository.loadMessages("s")).toEqual([]);
    },
  );

  it("preserva um retorno e a medição anterior quando a recusa não traz uso", async () => {
    const transport = queue(
      { ...normal, finishReason: "tool_calls", toolCalls: [tool] },
      { ...refused, usage: null },
    );
    const { runtime, dispatch } = conversation(transport);
    await expect(runtime.runTurn(turn)).rejects.toMatchObject({
      apiCalls: 2,
      usageTotal: measured,
      toolCalls: [{ id: "c1", result: "gravado" }],
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(transport.complete).toHaveBeenCalledTimes(2);
  });

  it("o sinal recebido por Responses chega ao runtime sem função e sem nova consulta", async () => {
    const post = vi.fn(() =>
      Promise.resolve({
        status: 200,
        headers: new Headers(),
        body: sse(done(refusal), completed(call)),
      }),
    );
    const { runtime, dispatch } = conversation(new ResponsesModel(client(post)));
    await expect(runtime.runTurn(turn)).rejects.toMatchObject({
      cause: { code: "content_filter" },
      usageTotal: measured,
      toolCalls: [],
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "veta o lote recusado só no progresso (efeito anterior %s)",
    async (prior) => {
      const bodies = [
        ...(prior ? [sse(completed({ ...call, call_id: "anterior" }))] : []),
        sse(progress(call, refusal), completed(call)),
      ];
      const post = vi.fn(() =>
        Promise.resolve({
          status: 200,
          headers: new Headers(),
          body: bodies.shift() ?? sse(completed(text)),
        }),
      );
      const { runtime, dispatch, repository } = conversation(new ResponsesModel(client(post)));
      await expect(runtime.runTurn(turn)).rejects.toMatchObject({
        cause: { code: "content_filter" },
        apiCalls: prior ? 2 : 1,
        usageTotal: prior
          ? { ...measured, inputTokens: 20, cacheReadTokens: 4, outputTokens: 6 }
          : measured,
        toolCalls: prior ? [{ id: "anterior", result: "gravado" }] : [],
      });
      expect(dispatch).toHaveBeenCalledTimes(prior ? 1 : 0);
      expect(post).toHaveBeenCalledTimes(prior ? 2 : 1);
      expect(repository.loadMessages("s")).toEqual([]);
    },
  );

  it("não grava recusa como resumo nem chama o provedor novamente", async () => {
    const transport = queue(refused);
    const { runtime, repository } = conversation(transport);
    repository.createSession({ id: "s", systemPrompt: "sys", model: turn.model, cwd: turn.cwd });
    for (const content of ["x".repeat(16000), "recente"])
      repository.commitTurn({
        sessionId: "s",
        user: { role: "user", content },
        assistant: { role: "assistant", content: "ok" },
        cost: null,
        usage: null,
        apiCalls: 1,
      });
    const history = repository.loadMessages("s");
    await expect(runtime.runTurn({ ...turn, sessionId: "s" })).rejects.toMatchObject({
      cause: { code: "content_filter" },
      apiCalls: 1,
      usageTotal: measured,
    });
    expect(transport.complete).toHaveBeenCalledTimes(1);
    expect(repository.loadMessages("s")).toEqual(history);
  });

  it.each([
    [false, marker],
    [false, null],
    [true, marker],
    [true, null],
  ] as const)(
    "mantém o contrato do servidor e veta ferramentas (lote %s, texto %s)",
    async (withTools, content) => {
      const transport = queue({ ...refused, content, toolCalls: withTools ? batch : [] });
      const dispatch = vi.fn(() => Promise.resolve({ role: "tool" }));
      const service = new CompletionService({
        transport,
        streamingTransport: transport,
        systemPrompt: () => "system",
        toolDispatcher: { dispatch },
        provider: turn.provider,
        maxIterations: 3,
        defaultMaxTokens: 200,
      });
      const answer = service.run({
        model: turn.model,
        history: [],
        userText: turn.input,
        usageMessages: [],
        temperature: null,
        maxTokens: null,
      });
      if (withTools) await expect(answer).rejects.toThrow(/content_filter/u);
      else
        await expect(answer).resolves.toMatchObject({
          content: content ?? "",
          finishReason: "stop",
        });
      expect(dispatch).not.toHaveBeenCalled();
      expect(transport.complete).toHaveBeenCalledTimes(1);
      expect(transport.close).not.toHaveBeenCalled();
    },
  );
});

function write(path: string, content: string) {
  return {
    id: path,
    type: "function",
    function: { name: "write_file", arguments: JSON.stringify({ path, content }) },
  };
}

function reply(reason: string, content: string | null, ...calls: ReturnType<typeof write>[]) {
  return {
    choices: [
      {
        finish_reason: reason,
        message: { role: "assistant", content, tool_calls: calls },
      },
    ],
    usage: { prompt_tokens: 5, completion_tokens: 2 },
  };
}

type Reply = ReturnType<typeof reply>;
type Step = Omit<Reply, "usage"> & { usage?: Reply["usage"]; sql?: string };

async function chat(...answers: Step[]) {
  const cwd = mkdtempSync(join(tmpdir(), "lohra-recusa-"));
  const home = join(cwd, ".lohra");
  const posts: string[] = [];
  const server = createServer((request, response) => {
    request.resume();
    response.setHeader("Content-Type", "application/json");
    if (request.method !== "POST") return void response.end('{"models":[]}');
    posts.push(request.url ?? "");
    const { sql, ...answer }: Step = answers.shift() ?? reply("stop", "fim");
    if (sql) {
      const db = new Database(join(home, "state.db"));
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
    }
    response.end(JSON.stringify(answer));
  });
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    rmSync(cwd, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("porta ausente");
  const url = "http://127.0.0.1:" + String(address.port);
  async function run(session?: string) {
    let stdout = "",
      stderr = "";
    const code = await runCli(
      [
        "chat",
        "--provider",
        "ollama",
        "--model",
        "probe",
        "--no-input",
        "--json",
        ...(session ? ["--session", session] : []),
        turn.input,
      ],
      {
        cwd,
        environment: {
          HOME: cwd,
          LOHRA_HOME: home,
          CODEX_HOME: join(cwd, ".codex"),
          LOHRA_NO_WIZARD: "1",
          LOHRA_PROVIDER_BASE_URL: url + "/v1",
          LOHRA_OLLAMA_CONNECT_URL: url + "/tags",
        },
        stdout: (line) => {
          stdout += line;
        },
        stderr: (line) => {
          stderr += line;
        },
      },
    );
    const db = new Database(join(home, "state.db"), { readonly: true });
    try {
      const messages = db.prepare("SELECT * FROM messages").all();
      const effects = db.prepare("SELECT pending FROM chat_effects").all();
      const notices = db.prepare("SELECT message FROM operator_notices").all();
      const counts = db
        .prepare("SELECT api_call_count, input_tokens, output_tokens FROM sessions")
        .get();
      const answer = JSON.parse(stdout) as { session_id: string; recovery?: { id: string } };
      return { cwd, posts, messages, effects, notices, code, stdout, stderr, answer, counts };
    } finally {
      db.close();
    }
  }
  const first = await run();
  return { ...first, resume: () => run(first.answer.session_id) };
}

function totals(count: number) {
  return { api_call_count: count, input_tokens: 5 * count, output_tokens: 2 * count };
}

describe("chat com provedor HTTP local", () => {
  const prior = reply("tool_calls", null, write("primeiro", "feito"));
  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])("retém só o que foi executado (efeito anterior %s, lote %s)", async (before, withTools) => {
    const calls = withTools ? [write("segundo", marker), write("terceiro", marker)] : [];
    const result = await chat(
      ...(before ? [prior] : []),
      reply("content_filter", marker, ...calls),
    );
    const { cwd, posts, messages, effects, notices, code, stdout, stderr, answer } = result;
    const count = before ? 2 : 1;
    expect(existsSync(join(cwd, "segundo"))).toBe(false);
    expect(existsSync(join(cwd, "terceiro"))).toBe(false);
    expect(posts).toHaveLength(count);
    expect(code).toBe(1);
    expect(answer).toMatchObject({
      error: expect.stringContaining("content_filter") as string,
      completed: false,
      output: null,
      reasoning: null,
      api_calls: count,
      usage_total: { input_tokens: count * 5, output_tokens: count * 2 },
      tool_calls: before ? [{ id: "primeiro", name: "write_file" }] : [],
    });
    expect(result.counts).toEqual(totals(count));
    expect(answer).toMatchObject({ session: totals(count) });
    expect(stderr).toContain("content_filter");
    expect(stdout + stderr + JSON.stringify(notices)).not.toContain(marker);
    expect(messages).toEqual([]);
    if (before) {
      expect(readFileSync(join(cwd, "primeiro"), "utf8")).toBe("feito");
      expect(answer.recovery).toMatchObject({ status: "pending" });
      expect(answer.recovery?.id).toBeTruthy();
      expect(effects).toEqual([{ pending: answer.recovery?.id }]);
    } else {
      expect(answer.recovery).toBeUndefined();
      expect(effects).toEqual([]);
    }
  });

  it("a retomada explícita soma só a nova chamada, sem repetir a escrita", async () => {
    const first = await chat(prior, reply("content_filter", marker), reply("stop", "fim"));
    expect(first.counts).toEqual(totals(2));
    const next = await first.resume();
    expect(next.code).toBe(0);
    expect(next.posts).toHaveLength(3);
    expect(next.counts).toEqual(totals(3));
    expect(next.answer).toMatchObject({
      api_calls: 1,
      session: totals(3),
      tool_calls: [],
      recovery: { status: "reconciled" },
    });
    expect(next.effects).toEqual([]);
    expect(JSON.stringify(next.messages)).not.toContain(marker);
  });

  it("não inventa uma medição quando o provedor omite o uso", async () => {
    const { choices } = reply("content_filter", marker);
    const result = await chat({ choices });
    expect(result.code).toBe(1);
    expect(result.counts).toEqual(totals(0));
    expect(result.answer).toMatchObject({ api_calls: 1, usage_total: null });
  });

  it.each([
    ["CHAT_EFFECT_FENCE_LOST", "UPDATE chat_effects SET holder='outro'"],
    [
      "CHAT_EFFECT_STATE_ERROR",
      "CREATE TRIGGER veto BEFORE UPDATE OF input_tokens ON sessions BEGIN SELECT RAISE(ABORT,'PRIVADO'); END",
    ],
  ])("mantém a medição só no JSON se houver %s", async (error, sql) => {
    const result = await chat({ ...reply("content_filter", marker), sql });
    expect(result.posts).toHaveLength(1);
    expect(result.code).toBe(1);
    expect(result.answer).toMatchObject({
      error,
      api_calls: 1,
      completed: false,
      usage_total: { input_tokens: 5, output_tokens: 2 },
    });
    expect(result.answer).not.toHaveProperty("session");
    expect(result.counts).toEqual(totals(0));
    expect(result.messages).toEqual([]);
    expect(result.stdout + result.stderr).not.toContain(marker);
  });

  it.each(["stop", "length"])(
    "mantém a escrita autorizada e o texto final em %s",
    async (reason) => {
      const { answer, code, cwd, posts, messages, counts } = await chat(
        prior,
        reply(reason, "content_filter"),
      );
      expect(readFileSync(join(cwd, "primeiro"), "utf8")).toBe("feito");
      expect(code).toBe(reason === "stop" ? 0 : 1);
      expect(answer).toMatchObject({
        completed: reason === "stop",
        stop_reason: reason,
        output: "content_filter",
        api_calls: 2,
        usage: { input_tokens: 5, output_tokens: 2 },
        usage_total: { input_tokens: 10, output_tokens: 4 },
        tool_calls: [{ id: "primeiro" }],
      });
      expect(posts).toHaveLength(2);
      expect(counts).toEqual(totals(2));
      expect(messages.at(-1)).toMatchObject({ content: "content_filter", finish_reason: reason });
    },
  );
});
