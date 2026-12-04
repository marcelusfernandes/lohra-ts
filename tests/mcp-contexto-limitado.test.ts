import { describe, expect, it, onTestFinished, vi } from "vitest";

import { MCP_RESULT_MAX_BYTES, projectMcpResults } from "../src/context/mcp-context.js";
import { estimateRequestTokens, estimateTokens } from "../src/context/token-estimate.js";
import { buildTranscript } from "../src/conversation/compaction.js";
import {
  AnthropicMessagesModel,
  ChatCompletionsModel,
  ConversationRuntime,
  ResponsesModel,
  SqliteConversationRepository,
} from "../src/conversation/index.js";
import { wrapCallResult } from "../src/mcp/tools.js";
import { SessionRepository, openStateDatabase } from "../src/state/index.js";
import {
  AnthropicMessagesClient,
  AnthropicMessagesTransport,
  ChatCompletionsClient,
  ChatCompletionsTransport,
  ResponsesClient,
  ResponsesTransport,
  type NormalizedResponse,
} from "../src/transports/index.js";

const name = "mcp_example_inventory";
const call = { id: "a", type: "function", function: { name, arguments: "{}" } };
const assistant = { role: "assistant", content: null, tool_calls: [call] };
const tool = (content: string) => ({ role: "tool", tool_call_id: "a", name, content });
const wrap = (text: string, isError = false) =>
  wrapCallResult({ isError, content: [{ type: "text", text }] });
const large = wrap("abc".repeat(20000) + "TAIL");
const history = [assistant, { role: "tool", tool_call_id: "a", content: large }];

function preview(original: string) {
  const message = Object.freeze(tool(original));
  const [projection] = projectMcpResults(Object.freeze([message]));
  const content = projection?.content as string;
  expect(Buffer.byteLength(content)).toBeLessThanOrEqual(8192);
  expect(projection).toEqual({ ...message, content });
  expect(message.content).toBe(original);
  const result = JSON.parse(content) as { content: string; error: string; ok?: boolean };
  expect(result).toMatchObject({
    untrusted: true,
    truncated: true,
    original_bytes: Buffer.byteLength(original),
  });
  return result;
}

describe("MCP no contexto do modelo", () => {
  it("preserva o envelope no limite exato e sinaliza um único byte excedente", () => {
    expect(MCP_RESULT_MAX_BYTES).toBe(8192);
    const exact = "😀" + "x".repeat(8192 - Buffer.byteLength(wrap("😀")));
    const messages = [tool(wrap(exact)), tool(wrap("falha", true))];
    expect(projectMcpResults(messages)).toEqual(messages);
    expect(preview(wrap(exact + "x"))).toMatchObject({ ok: true });
  });

  it.each([true, false])("conta Unicode e escapes do JSON, erro=%s", (isError) => {
    const text = '🤖ç\n\u0000"\\'.repeat(3000);
    const result = preview(wrap(text, isError));
    const sample = isError ? result.error : result.content;
    expect(sample.length).toBeGreaterThan(1000);
    expect(text.startsWith(sample)).toBe(true);
    expect(Buffer.from(sample).toString()).toBe(sample);
    if (isError) {
      expect(result).not.toHaveProperty("ok");
      expect(result).not.toHaveProperty("content");
    } else {
      expect(result.ok).toBe(true);
      expect(result).not.toHaveProperty("error");
    }
  });

  it("mantém metadados depois da coleção e uma amostra inicial de registros inteiros", () => {
    const entries = Array.from({ length: 2000 }, (_, i) => ({ i, label: 'á"🚀' + String(i) }));
    const totals = { count: 2000, nested: { ready: false } };
    const raw = wrap(JSON.stringify({ arbitrary: entries, totals, cursor: "more" }));
    const sample = JSON.parse(preview(raw).content) as { arbitrary: unknown[] };
    expect(sample).toMatchObject({ totals, cursor: "more" });
    expect(sample.arbitrary.length).toBeGreaterThan(1);
    expect(sample.arbitrary).toEqual(entries.slice(0, sample.arbitrary.length));
    expect(preview(raw)).toEqual(preview(raw));
  });

  it("prioriza o resumo e o início da lista quando uma descrição quase ocupa todo o teto", () => {
    const description = "x".repeat(8080);
    const rows = Array.from({ length: 2000 }, (_, id) => ({ id }));
    const summary = { count: rows.length };
    const sample = preview(wrap(JSON.stringify({ description, rows, summary }))).content;
    const reversed = preview(wrap(JSON.stringify({ summary, rows, description }))).content;
    const data = JSON.parse(sample) as { rows: unknown[] };
    expect(data).toMatchObject({ summary });
    expect(data.rows.length).toBeGreaterThan(0);
    expect(data.rows).toEqual(rows.slice(0, data.rows.length));
    expect(reversed).toBe(sample);
  });

  it("reserva espaço para coleções concorrentes e resumo Unicode em qualquer ordem", () => {
    const note = "🗂".repeat(2000);
    const stats = { nested: { total: 1234, label: 'á"\\\n' } };
    const alpha = Array.from({ length: 1500 }, (_, n) => ({ n, label: "🗂".repeat(4) }));
    const beta = Array.from({ length: 30 }, (_, n) => ({ n, detail: '"🚀'.repeat(120) }));
    const sample = preview(wrap(JSON.stringify({ note, beta, stats, alpha }))).content;
    const reversed = preview(wrap(JSON.stringify({ alpha, stats, beta, note }))).content;
    const data = JSON.parse(sample) as { alpha: unknown[]; beta: unknown[] };
    expect(data).toMatchObject({ stats });
    expect(data.alpha.length).toBeGreaterThan(0);
    expect(data.beta.length).toBeGreaterThan(0);
    expect(data.alpha).toEqual(alpha.slice(0, data.alpha.length));
    expect(data.beta).toEqual(beta.slice(0, data.beta.length));
    expect(reversed).toBe(sample);
  });

  it("mantém a primeira linha larga se ela couber com o resumo e a outra amostra", () => {
    const details = { notes: "á".repeat(3500) };
    const totals = { count: 300 };
    const small = Array.from({ length: 300 }, (_, n) => ({ n }));
    const wide = [{ id: 0, memo: "🚀".repeat(1600) }, { id: 1 }];
    const raw = wrap(JSON.stringify({ details, small, totals, wide }));
    const data = JSON.parse(preview(raw).content) as { small: unknown[]; wide: unknown[] };
    expect(data).toMatchObject({ totals });
    expect(data.small[0]).toEqual(small[0]);
    expect(data.wide[0]).toEqual(wide[0]);
  });

  it("conserva campos pequenos do primeiro registro mesmo quando ele sozinho excede o teto", () => {
    const summary = { count: 1 };
    const rows = [{ description: "x".repeat(20000), id: "first", active: true }];
    const raw = wrap(JSON.stringify({ rows, summary }));
    expect(JSON.parse(preview(raw).content)).toEqual({
      summary,
      rows: [{ id: "first", active: true }],
    });
  });

  it.each(['{"n":1e999,"text":"', "[invalid", "[".repeat(20000)])(
    "limita o prefixo textual quando a amostragem estruturada é inviável (%#)",
    (start) => {
      const text = start + "x".repeat(10000) + '"}';
      const sample = preview(wrap(text)).content;
      expect(sample.length).toBeGreaterThan(1000);
      expect(text.startsWith(sample)).toBe(true);
    },
  );

  it("mantém o início de uma lista na raiz sem arredondar identificadores grandes", () => {
    const item = '{"id":9007199254740993,"x":1.0}';
    const raw = wrap("[" + Array<string>(2000).fill(item).join(",") + "]");
    const sample = preview(raw).content;
    expect(sample.startsWith("[" + item + ",")).toBe(true);
    expect(JSON.parse(sample)).toBeInstanceOf(Array);
  });

  it("usa o id da chamada no lote atual sem atingir outras tools ou mensagens", () => {
    const local = { ...call, id: "b", function: { ...call.function, name: "local" } };
    const anonymous = { role: "tool", name: null, tool_call_id: "a", content: large };
    const messages = [
      { ...assistant, tool_calls: [call, local] },
      { ...anonymous, tool_call_id: "b" },
      anonymous,
      { ...tool(large), name: "local" },
      { ...tool(large), role: "user" },
      anonymous,
    ];
    const projected = projectMcpResults(messages);
    expect(projected[2]?.content).toBe(projectMcpResults([tool(large)])[0]?.content);
    expect(projected[2]?.content).not.toBe(large);
    for (const i of [0, 1, 3, 4, 5]) expect(projected[i]).toEqual(messages[i]);
  });

  it("estima e compacta o texto projetado antes de avaliar o orçamento", () => {
    const projected = projectMcpResults(history);
    const budget = estimateTokens(projected).tokens;
    expect(budget).toBeLessThan(4000);
    expect(estimateRequestTokens({ system: "", messages: history, tools: [] }).tokens).toBe(budget);
    const summary = buildTranscript(history, budget);
    expect(summary.truncated).toBe(false);
    expect(summary.transcript).toContain("tool: " + String(projected[1]?.content));
    expect(summary.transcript).not.toContain("TAIL");
    expect(history[1]?.content).toBe(large);
  });
});

const options = { baseUrl: "http://localhost", apiKey: "fake" };
const answer: NormalizedResponse = {
  content: "done",
  finishReason: "stop",
  toolCalls: [],
  reasoning: null,
  usage: null,
  providerData: null,
};

describe("envio de resultados MCP", () => {
  it("preserva o retorno e o SQLite integrais e limita a geração e a retomada sem name", async () => {
    const state = openStateDatabase(":memory:", { journalMode: (_, mode) => mode });
    onTestFinished(() => {
      state.close();
    });
    const repository = new SqliteConversationRepository(
      new SessionRepository(state.database, () => 1000, state.ftsEnabled),
    );
    const client = new ChatCompletionsClient({
      ...options,
      transport: new ChatCompletionsTransport(),
    });
    const create = vi
      .spyOn(client, "create")
      .mockResolvedValueOnce({
        ...answer,
        content: null,
        finishReason: "tool_calls",
        toolCalls: [{ ...call.function, id: call.id, providerData: null }],
      })
      .mockResolvedValue(answer);
    const runtime = new ConversationRuntime({
      repository,
      transport: new ChatCompletionsModel(client),
      environment: { LOHRA_CONTEXT_WINDOW: "10000" },
      promptSnapshot: () => "system",
      idSource: () => "s",
      clock: () => 1000,
      toolDispatcher: {
        dispatch: () => Promise.resolve({ role: "tool", tool_call_id: "a", content: large }),
      },
    });
    const input = { input: "query", model: "m", provider: "openrouter", cwd: "/tmp" };
    const first = await runtime.runTurn(input);
    expect(first.toolCalls?.[0]?.result).toBe(large);
    await runtime.runTurn({ ...input, sessionId: first.sessionId });
    expect(create).toHaveBeenCalledTimes(3);
    for (const [kwargs] of create.mock.calls.slice(1)) {
      expect(kwargs.messages).toContainEqual(projectMcpResults(history)[1]);
      expect(JSON.stringify(kwargs)).not.toContain("TAIL");
    }
    expect(repository.loadMessages(first.sessionId).find((m) => m.role === "tool")?.content).toBe(
      large,
    );
  });

  it("aplica a mesma projeção a Anthropic em streaming e Responses", async () => {
    const anthropic = new AnthropicMessagesClient({
      ...options,
      transport: new AnthropicMessagesTransport(),
    });
    const responses = new ResponsesClient({
      baseUrl: options.baseUrl,
      token: "fake",
      accountId: "id",
      transport: new ResponsesTransport(),
    });
    const stream = vi.spyOn(anthropic, "stream").mockResolvedValue(answer);
    const create = vi.spyOn(responses, "create").mockResolvedValue(answer);
    const req = {
      messages: history,
      system: "",
      model: "m",
      temperature: null,
      effort: null,
      maxTokens: 100,
      tools: [],
      signal: new AbortController().signal,
    };
    await new AnthropicMessagesModel(anthropic, true).complete(req);
    await new ResponsesModel(responses).complete(req);
    const content = projectMcpResults(history)[1]?.content;
    expect(stream.mock.calls[0]?.[0].messages).toContainEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "a", content }],
    });
    expect(create.mock.calls[0]?.[0].input).toContainEqual({
      type: "function_call_output",
      call_id: "a",
      output: content,
    });
  });
});
