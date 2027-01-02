import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { openStateDatabase, SessionRepository, stateDatabasePath } from "../src/state/index.js";
import {
  AnthropicMessagesClient,
  AnthropicMessagesTransport,
  classifyProviderError,
  emptyPartialStream,
  NativeChatHttpPort,
  StreamAbortedError,
} from "../src/transports/index.js";

const secret = "MARCADOR_PRIVADO_1238";
const text = "TRECHO_NAO_ENTREGUE_1238";
const start = { type: "message_start", message: { usage: { input_tokens: 12, output_tokens: 1 } } };
const textStart = {
  type: "content_block_start",
  index: 0,
  content_block: { type: "text", text: "" },
};
const delta = {
  type: "content_block_delta",
  index: 0,
  delta: { type: "text_delta", text },
};
const stop = { type: "message_stop" };
const finish = (reason: unknown = "end_turn") => ({
  type: "message_delta",
  delta: { stop_reason: reason },
  usage: { output_tokens: 4 },
});
const report = { input_tokens: 12, output_tokens: 4 };
const measured = { inputTokens: 12, outputTokens: 4 };
const fault = (type: string) => ({ type: "error", error: { type, message: secret } });
const events = (...frames: unknown[]) =>
  frames.map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join("");
const bodyOf = (body: string) => ({
  body: Buffer.from(body),
  status: 200,
  headers: new Headers({
    "content-type": body.startsWith("{") ? "application/json" : "text/event-stream",
  }),
});
const toolStart = {
  type: "content_block_start",
  index: 0,
  content_block: { type: "tool_use", name: "write_file", id: "tool_1", input: {} },
};
const toolEnd = { type: "content_block_stop", index: 0 };
const args = (partial_json: unknown) => ({
  type: "content_block_delta",
  index: 0,
  delta: { type: "input_json_delta", partial_json },
});
const completeTool = (...parts: unknown[]) =>
  events(start, toolStart, ...parts, toolEnd, finish("tool_use"), stop);

function queue(body: string) {
  const post = vi.fn(() => Promise.resolve(bodyOf(body)));
  const client = new AnthropicMessagesClient({
    baseUrl: "http://127.0.0.1:1",
    apiKey: secret,
    transport: new AnthropicMessagesTransport(),
    http: { post },
  });
  return { client, post };
}

describe("respostas incompletas da Anthropic (#1238)", () => {
  it.each([
    ["sem message_stop", events(start, delta, finish()), "INCOMPLETE"],
    ["sem stop_reason", events(start, delta, stop), "INCOMPLETE"],
    ["stop_reason vazio", events(start, delta, finish(" "), stop), "INCOMPLETE"],
    ["stop_reason numérico", events(start, delta, finish(7), stop), "INCOMPLETE"],
    ["corpo vazio", "", "INCOMPLETE"],
    ["apenas ping", events({ type: "ping" }), "INCOMPLETE"],
    ["HTML", "<html>" + secret + "</html>", "INVALID_STREAM"],
    [
      "evento com JSON inválido",
      events(start, delta) + "data: " + secret + "\n\n",
      "INVALID_STREAM",
    ],
    [
      "message_stop sem delimitador",
      events(start, delta, finish()) + events(stop).trimEnd(),
      "INVALID_STREAM",
    ],
    [
      "evento de resposta após message_stop",
      events(start, finish(), stop, delta),
      "INVALID_STREAM",
    ],
    ["error antes do encerramento", events(start, delta, fault(secret), finish(), stop), "ERROR"],
    ["error após message_stop", events(start, delta, finish(), stop, fault(secret)), "ERROR"],
    ["error nomeado", events(start, delta) + "event: error\n\n", "ERROR"],
  ])("recusa %s com causa local e sem repetir o envio", async (_, body, code) => {
    const { client, post } = queue(body);
    const error: unknown = await client.stream({}).catch((cause: unknown) => cause);
    expect(error).toMatchObject({
      code: "ANTHROPIC_" + code,
      message: expect.stringContaining("ANTHROPIC_" + code) as unknown,
    });
    expect(String(error) + JSON.stringify(error)).not.toMatch(
      /MARCADOR_PRIVADO|TRECHO_NAO_ENTREGUE/u,
    );
    expect(post).toHaveBeenCalledOnce();
  });

  it.each([
    ["overloaded_error", "route_fault"],
    ["rate_limit_error", "quota_exhausted"],
    ["authentication_error", "auth_failed"],
    [secret, "unknown"],
  ] as const)("classifica %s em SSE e em JSON HTTP 200", async (type, kind) => {
    const error = { ...fault(type), usage: report };
    for (const [method, body] of [
      ["stream", events(start, delta, error, finish(), stop)],
      ["stream", "event: error\n" + events({ ...error.error, usage: report })],
      ["stream", JSON.stringify(error)],
      ["create", JSON.stringify(error)],
    ] as const) {
      const { client, post } = queue(body);
      const cause: unknown = await client[method]({}).catch((e: unknown) => e);
      expect(cause).toMatchObject({ code: "ANTHROPIC_ERROR", usage: measured });
      expect(classifyProviderError(cause)).toBe(kind);
      expect(String(cause) + JSON.stringify(cause)).not.toMatch(
        /MARCADOR_PRIVADO|TRECHO_NAO_ENTREGUE/u,
      );
      expect(post).toHaveBeenCalledOnce();
    }
  });

  it("recupera os contadores completos sem contabilizar repetição ou a cauda pendente", async () => {
    const updates = events(start, delta, finish(), finish(), {
      type: "message_delta",
      usage: { input_tokens: null, output_tokens: 0 },
    });
    const pending = events({ type: "message_delta", usage: { output_tokens: 99 } }).trimEnd();
    const { client } = queue(updates + pending);
    await expect(client.stream({})).rejects.toMatchObject({
      usage: { inputTokens: 12, outputTokens: 0 },
    });
  });

  it.each(['{"path":', "[]", "null", "42", 42])(
    "recusa argumentos inválidos ou que não formam um objeto %#",
    async (input) => {
      const { client, post } = queue(completeTool(args(input)));
      await expect(client.stream({})).rejects.toMatchObject({
        code: "ANTHROPIC_INVALID_TOOL_CALL",
        usage: measured,
      });
      expect(post).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [toolStart, args('{"path":'), toolStart],
    [toolStart, { ...args('{"path":'), index: 1 }],
  ])("um segundo bloco não esconde argumentos inválidos no lote %#", async (...parts) => {
    const { client, post } = queue(events(start, ...parts, finish("tool_use"), stop));
    await expect(client.stream({})).rejects.toMatchObject({
      code: "ANTHROPIC_INVALID_TOOL_CALL",
      usage: measured,
    });
    expect(post).toHaveBeenCalledOnce();
  });

  it.each([[[]], [[args("")]], [[args("{"), args("}")]]])(
    "aceita a ferramenta sem argumentos %#",
    async (parts) => {
      const { client } = queue(completeTool(...parts));
      await expect(client.stream({})).resolves.toMatchObject({
        finishReason: "tool_calls",
        toolCalls: [{ id: "tool_1", name: "write_file", arguments: "{}" }],
        usage: measured,
      });
    },
  );

  it.each([
    ["end_turn", "stop"],
    ["max_tokens", "length"],
    ["refusal", "content_filter"],
    ["pause_turn", "pause"],
  ])("mantém %s, ping e evento desconhecido", async (reason, normalized) => {
    const { client } = queue(
      events(
        start,
        { type: "ping" },
        { type: "future_event", usage: { input_tokens: 99 } },
        textStart,
        delta,
        toolEnd,
        finish(reason),
        stop,
      ),
    );
    const onText = vi.fn();
    await expect(client.stream({}, { onText })).resolves.toMatchObject({
      content: text,
      finishReason: normalized,
      usage: measured,
    });
    expect(onText).toHaveBeenCalledExactlyOnceWith(text);
  });

  it("mantém a causa e o parcial no cancelamento em voo", async () => {
    const cause = new Error("cancelamento local");
    const partialBody = Buffer.from(events(start, delta, toolStart, args('{"path":')));
    const post = vi
      .fn()
      .mockRejectedValue(new StreamAbortedError(emptyPartialStream, { cause, partialBody }));
    const client = new AnthropicMessagesClient({
      baseUrl: "http://127.0.0.1:1",
      apiKey: secret,
      transport: new AnthropicMessagesTransport(),
      http: { post },
    });
    const onText = vi.fn();
    await expect(client.stream({}, { onText })).rejects.toMatchObject({
      cause,
      partial: { text, usage: { inputTokens: 12, outputTokens: 1 } },
    });
    expect(onText).toHaveBeenCalledExactlyOnceWith(text);
    expect(post).toHaveBeenCalledOnce();
  });
});

describe("chat Anthropic em perfil descartável", () => {
  it.each([
    ["texto", events(start, delta, finish()), "INCOMPLETE"],
    ["JSON", JSON.stringify({ ...fault("authentication_error"), usage: report }), "ERROR"],
    ["texto", completeTool(args('{"path":')), "INVALID_TOOL_CALL"],
  ])("sai em erro em %s, preserva uso e recusa entrega (%#)", async (mode, body, reason) => {
    const root = mkdtempSync(join(tmpdir(), "lohra-anthropic-"));
    const environment = {
      HOME: root,
      USERPROFILE: root,
      LOHRA_HOME: join(root, ".lohra"),
      ANTHROPIC_API_KEY: secret,
      LOHRA_PROVIDER_BASE_URL: "http://127.0.0.1:1",
    };
    const dbPath = stateDatabasePath(environment);
    const initialDb = openStateDatabase(dbPath);
    try {
      new SessionRepository(initialDb.database).createSession({
        id: "fixture",
        model: "claude-fixture",
        cwd: root,
        systemPrompt: "Você é um assistente de teste.",
      });
    } finally {
      initialDb.close();
    }
    const post = vi.spyOn(NativeChatHttpPort.prototype, "post").mockResolvedValue(bodyOf(body));
    onTestFinished(() => {
      post.mockRestore();
      rmSync(root, { recursive: true, force: true });
    });
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(
      [
        "chat",
        "--provider",
        "anthropic",
        "--model",
        "claude-fixture",
        "--no-input",
        "--session",
        "fixture",
        ...(mode === "JSON" ? ["--json"] : []),
        "Execute a tarefa de teste.",
      ],
      {
        cwd: root,
        environment,
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      },
    );
    expect(code).toBe(1);
    expect(err.join("")).toContain("ANTHROPIC_" + reason);
    expect([...err, ...out].join("")).not.toMatch(/MARCADOR_PRIVADO|TRECHO_NAO_ENTREGUE/u);
    if (mode === "JSON")
      expect(JSON.parse(out.join(""))).toMatchObject({
        completed: false,
        api_calls: 1,
        output: null,
        tool_calls: [],
        usage_total: { input_tokens: 12, output_tokens: 4 },
      });
    expect(post).toHaveBeenCalledOnce();
    expect(existsSync(join(root, "resultado.txt"))).toBe(false);
    const db = openStateDatabase(dbPath);
    try {
      expect(
        db.database.prepare("SELECT content FROM messages WHERE role = 'assistant'").all(),
      ).toEqual([]);
      expect(
        db.database
          .prepare("SELECT input_tokens, output_tokens, api_call_count FROM sessions")
          .get(),
      ).toMatchObject({
        input_tokens: 12n,
        output_tokens: 4n,
        api_call_count: 1n,
      });
    } finally {
      db.close();
    }
  });
});
