import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { assert, describe, expect, it, onTestFinished, vi } from "vitest";

import { runCli } from "../src/cli.js";
import { ChatCompletionsModel } from "../src/conversation/chat-completions-model.js";
import { trackChatAttempt } from "../src/conversation/types.js";
import { openStateDatabase, stateDatabasePath } from "../src/state/index.js";
import { chatFailureUsage } from "../src/transports/client.js";
import { ResponseTooLargeError } from "../src/transports/errors.js";
import {
  ChatCompletionsClient,
  ChatCompletionsTransport,
  NativeChatHttpPort,
  StreamAbortedError,
} from "../src/transports/index.js";

const timeoutMs = 250;
const usage = { prompt_tokens: 12, completion_tokens: 4 };
const measured = {
  inputTokens: 12,
  outputTokens: 4,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
};
const secret = "segredo-remoto";
const path = "saida.txt";
const sse = (payload: unknown) => "data: " + JSON.stringify(payload) + "\n\n";
const text = "resposta-final";

function toolCall(content: string) {
  return {
    index: 0,
    id: "call",
    type: "function",
    function: { name: "write_file", arguments: JSON.stringify({ path, content }) },
  };
}

function reply(format: "JSON" | "SSE", write?: string) {
  const message = write === undefined ? { content: text } : { tool_calls: [toolCall(write)] };
  const envelope = {
    metadata: secret,
    usage,
    choices: [
      {
        [format === "SSE" ? "delta" : "message"]: message,
        finish_reason: write === undefined ? "stop" : "tool_calls",
      },
    ],
  };
  return format === "SSE" ? sse(envelope) : JSON.stringify(envelope);
}

async function localServer(send: (response: ServerResponse, call: number) => void) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    request.setEncoding("utf8");
    let body = "";
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      requests.push(body);
      send(response, requests.length);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("porta indisponível");
  return { requests, baseUrl: "http://127.0.0.1:" + String(address.port) + "/v1" };
}

const outcome = ["queda", "prazo", "normal"] as const;
const framing = ["blocos", "comprimento"] as const;
type Outcome = (typeof outcome)[number];

function sendBody(
  response: ServerResponse,
  format: "JSON" | "SSE",
  mode: Outcome,
  frame: (typeof framing)[number],
  body: string,
): void {
  response.writeHead(200, {
    "content-type": format === "SSE" ? "text/event-stream" : "application/json",
    ...(frame === "blocos"
      ? { "transfer-encoding": "chunked" }
      : { "content-length": Buffer.byteLength(body) + Number(mode !== "normal") }),
  });
  if (mode === "normal") {
    response.end(body);
    return;
  }
  response.write(body);
  if (mode === "queda")
    response.write("", () => {
      setTimeout(() => {
        response.destroy();
      }, 25);
    });
}

async function runLocalChat(
  format: "JSON" | "SSE",
  mode: Outcome,
  frame: (typeof framing)[number],
  write: boolean,
  fetcher?: typeof fetch,
) {
  const { requests, baseUrl } = await localServer((response, call) => {
    if (write && call === 1) sendBody(response, format, "normal", frame, reply(format, "42"));
    else
      sendBody(
        response,
        format,
        mode,
        frame,
        reply(format, mode === "normal" ? undefined : "segunda escrita"),
      );
  });
  const root = mkdtempSync(join(tmpdir(), "lohra-uso-interrompido-"));
  const environment = {
    HOME: root,
    LOHRA_HOME: join(root, ".lohra"),
    LOHRA_PROVIDER_BASE_URL: baseUrl,
  };
  // A CLI não expõe o prazo. Reduza só o tempo de espera no transporte real.
  const port = new NativeChatHttpPort(fetcher);
  const nativePost = port.post.bind(port);
  const post = vi
    .spyOn(NativeChatHttpPort.prototype, "post")
    .mockImplementation((request, trackCleanup) =>
      nativePost({ ...request, timeoutMs }, trackCleanup),
    );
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
      "ollama",
      "--model",
      "m",
      "--no-input",
      ...(format === "JSON" ? ["--json"] : []),
      "Confira o resultado",
    ],
    {
      cwd: root,
      environment,
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    },
  );
  const db = openStateDatabase(stateDatabasePath(environment));
  onTestFinished(() => {
    db.close();
  });
  const stored = db.database
    .prepare("SELECT input_tokens, output_tokens, api_call_count FROM sessions")
    .get();
  const history = db.database.prepare("SELECT role, content FROM messages ORDER BY rowid").all();
  return {
    code,
    stdout: out.join(""),
    stderr: err.join(""),
    root,
    requests,
    posts: post.mock.calls.length,
    stored,
    history,
  };
}

describe.each(["JSON", "SSE"] as const)("consumo HTTP interrompido em %s (#1237)", (format) => {
  describe.each(framing)("transmissão por %s", (frame) => {
    it.each(outcome.flatMap((mode) => [false, true].map((write) => ({ mode, write }))))(
      "mede $mode com escrita anterior=$write",
      async ({ mode, write }) => {
        const result = await runLocalChat(format, mode, frame, write);
        const calls = write ? 2 : 1;
        const done = mode === "normal";
        expect(result.code).toBe(done ? 0 : 1);
        expect(result.requests).toHaveLength(calls);
        expect(result.posts).toBe(calls);
        expect(result.stderr + result.stdout).not.toMatch(/segredo-remoto|segunda escrita/u);
        if (write) {
          expect(readFileSync(join(result.root, path), "utf8")).toBe("42");
          expect(result.requests[1]).toContain("42");
        }
        expect(readdirSync(result.root).filter((name) => name !== ".lohra")).toEqual(
          write ? [path] : [],
        );
        expect(JSON.stringify(result.history)).not.toMatch(/segredo-remoto|segunda escrita/u);
        if (done) {
          expect(result.stdout).toContain(text);
          expect(result.history).toContainEqual({ role: "assistant", content: text });
        } else {
          expect(result.history).toEqual([]);
          expect(result.stdout).not.toContain(text);
          const reason =
            mode === "prazo"
              ? "REQUEST_TIMEOUT"
              : write
                ? "CHAT_EFFECT_PROVIDER_FAILED"
                : frame === "blocos"
                  ? "incomplete chunked read"
                  : "aborted";
          expect(result.stderr).toContain(reason);
          if (write) expect(result.stderr).toContain("--ack-effects");
        }
        if (format === "JSON")
          expect(JSON.parse(result.stdout)).toMatchObject({
            completed: done,
            output: done ? text : null,
            delivery_status: done ? "unverified" : "failed",
            api_calls: calls,
            usage_total: { input_tokens: 12 * calls, output_tokens: 4 * calls },
          });
        expect(result.stored).toEqual({
          input_tokens: BigInt(12 * calls),
          output_tokens: BigInt(4 * calls),
          api_call_count: BigInt(calls),
        });
      },
    );
  });
});

function client(
  baseUrl: string,
  options: { http?: NativeChatHttpPort; maxResponseBytes?: number; maxRetries?: number } = {},
) {
  return new ChatCompletionsClient({
    baseUrl,
    apiKey: "fixture",
    transport: new ChatCompletionsTransport(),
    timeoutMs,
    ...options,
  });
}
const kwargs = { model: "m", messages: [] };

describe("falha de leitura no fetch após HTTP 200 (#1237)", () => {
  const malformedFrame = 'data: {"' + secret + '"\n\n';

  it("ignora campos SSE desconhecidos na resposta completa", async () => {
    const body = "extension: ping\n\nextension: inline\n" + reply("SSE");
    const fetcher = vi.fn(() => Promise.resolve(new Response(body)));
    const { pending, seen } = trackRead(fetcher, "SSE");
    await expect(pending).resolves.toMatchObject({
      content: text,
      finishReason: "stop",
      usage: measured,
    });
    expect(seen).toEqual([text]);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("mantém a falha e mede evento posterior mesmo com fechamento regular", async () => {
    const fetcher = vi.fn(() => Promise.resolve(new Response(malformedFrame + reply("SSE"))));
    const { pending, progress, seen } = trackRead(fetcher, "SSE");
    await expect(pending).rejects.toMatchObject({ code: "CHAT_COMPLETIONS_INVALID_STREAM" });
    expect(progress.failureUsage).toEqual(measured);
    expect(seen).toEqual([]);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  const braceFields = ["{extension}: ping\n\n", "{}\r\n\r\n", '"data": ping\n\n'] as const;
  it.each(braceFields)("reconhece SSE com extensão %# no fechamento e na queda", async (prefix) => {
    const frame = reply("SSE");
    const cause = Object.freeze(new Error("socket reset"));
    const closedFetch = vi.fn(() => Promise.resolve(new Response(prefix + frame)));
    const closed = trackRead(closedFetch, "SSE");
    await expect(closed.pending).resolves.toMatchObject({ content: text, usage: measured });
    expect(closedFetch).toHaveBeenCalledOnce();

    const { fetcher, reads } = failAfter(200, [prefix, frame], cause);
    const interrupted = trackRead(fetcher, "SSE");
    const error: unknown = await interrupted.pending.catch((failure: unknown) => failure);
    expect(error).toBe(cause);
    expect(error).not.toHaveProperty("partialBody");
    expect(String(error) + JSON.stringify(error)).not.toContain(secret);
    expect(interrupted.seen).toEqual([]);
    expect(reads()).toBe(3);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(interrupted.progress.failureUsage).toEqual(measured);
  });

  it.each([true, false])(
    "distingue o JSON real de um campo SSE (%s integral)",
    async (complete) => {
      const json = JSON.stringify({ data: "data: " + secret, usage }, null, 2);
      const body = complete ? json : json.slice(0, -1);
      const closedFetch = vi.fn(() => Promise.resolve(new Response(body)));
      const closed = trackRead(closedFetch, "SSE");
      await expect(closed.pending).rejects.toMatchObject({
        code: "CHAT_COMPLETIONS_INVALID_STREAM",
      });
      const cause = Object.freeze(new Error("socket reset"));
      const { fetcher } = failAfter(200, body, cause);
      const interrupted = trackRead(fetcher, "SSE");
      await expect(interrupted.pending).rejects.toBe(cause);
      const expected = complete ? measured : null;
      expect(closed.progress.failureUsage).toEqual(expected);
      expect(interrupted.progress.failureUsage).toEqual(expected);
      expect(interrupted.seen).toEqual([]);
      expect(fetcher).toHaveBeenCalledOnce();
    },
  );

  const foreignCauses = [
    {
      name: "erro congelado de outro contexto",
      cause: runInNewContext('Object.freeze(new Error("socket reset"))') as unknown,
    },
    { name: "objeto simples congelado", cause: Object.freeze({ message: "socket reset" }) },
  ] as const;

  function failAfter(status: number, body: string | readonly string[], cause: unknown) {
    let reads = 0;
    const chunks = (typeof body === "string" ? [body] : body).map((chunk) =>
      new TextEncoder().encode(chunk),
    );
    const fetcher: typeof fetch = vi.fn(() =>
      Promise.resolve(
        new Response(
          new ReadableStream(
            {
              pull(controller) {
                const chunk = chunks[reads++];
                if (chunk !== undefined) controller.enqueue(chunk);
                else controller.error(cause);
              },
            },
            { highWaterMark: 0 },
          ),
          { status },
        ),
      ),
    );
    return { fetcher, reads: () => reads };
  }

  function trackRead(fetcher: typeof fetch, format: "JSON" | "SSE") {
    const seen: string[] = [];
    const model = new ChatCompletionsModel(
      client("http://127.0.0.1:9/v1", { http: new NativeChatHttpPort(fetcher) }),
      format === "SSE",
    );
    const request = {
      system: "fixture",
      messages: [],
      tools: [],
      model: kwargs.model,
      temperature: null,
      effort: null,
      maxTokens: null,
      signal: new AbortController().signal,
      onText: (delta: string) => seen.push(delta),
    };
    const progress = trackChatAttempt(request);
    return { progress, pending: model.complete(request), seen };
  }

  it("recupera o consumo do JSON integral sem substituir o erro congelado", async () => {
    const cause = Object.freeze(new Error("socket reset"));
    const { fetcher, reads } = failAfter(200, reply("JSON"), cause);
    const error: unknown = await client("http://127.0.0.1:9/v1", {
      http: new NativeChatHttpPort(fetcher),
    })
      .create(kwargs)
      .catch((failure: unknown) => failure);
    expect(error).toBe(cause);
    expect(error).not.toHaveProperty("partialBody");
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(reads()).toBe(2);
    expect(chatFailureUsage(error)).toEqual(measured);
  });

  it.each([
    { status: 200, body: reply("JSON").slice(0, -1), name: "JSON incompleto" },
    { status: 200, body: sse({ usage }).trimEnd(), name: "evento sem delimitador" },
    { status: 429, body: reply("JSON"), name: "HTTP 429" },
  ])("preserva a falha sem medição em $name", async ({ status, body }) => {
    const cause = Object.freeze(new Error("socket reset"));
    const { fetcher, reads } = failAfter(status, body, cause);
    const error: unknown = await client("http://127.0.0.1:9/v1", {
      http: new NativeChatHttpPort(fetcher),
    })
      .create(kwargs)
      .catch((failure: unknown) => failure);
    expect(error).toBe(cause);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(reads()).toBe(2);
    expect(chatFailureUsage(error)).toBeNull();
  });

  it("descarta a medição da falha anterior quando o mesmo erro volta sem medição", async () => {
    const cause = Object.freeze(new Error("socket reset"));
    const read = (status: number, body: string) =>
      client("http://127.0.0.1:9/v1", {
        http: new NativeChatHttpPort(failAfter(status, body, cause).fetcher),
      })
        .create(kwargs)
        .catch((failure: unknown) => failure);
    expect(await read(200, reply("JSON"))).toBe(cause);
    expect(chatFailureUsage(cause)).toEqual(measured);
    expect(await read(429, reply("JSON"))).toBe(cause);
    expect(chatFailureUsage(cause)).toBeNull();
  });

  describe.each(foreignCauses)("$name", ({ cause }) => {
    it.each(["JSON", "SSE"] as const)("recupera a medição em %s", async (format) => {
      const { fetcher, reads } = failAfter(200, reply(format), cause);
      const { pending, progress, seen } = trackRead(fetcher, format);
      const error: unknown = await pending.catch((failure: unknown) => failure);
      assert.instanceOf(error, Error);
      expect(error.cause).toBe(cause);
      expect(error).not.toHaveProperty("partialBody");
      expect(JSON.stringify(error)).not.toContain(secret);
      expect(progress).toMatchObject({ submitted: true, failureUsage: measured });
      expect(seen).toEqual([]);
      expect(fetcher).toHaveBeenCalledOnce();
      expect(reads()).toBe(2);
    });

    it.each([
      { status: 200, body: reply("JSON").slice(0, -1), format: "JSON", name: "JSON incompleto" },
      { status: 200, body: sse({ usage }).trimEnd(), format: "SSE", name: "SSE sem delimitador" },
      { status: 429, body: reply("SSE"), format: "SSE", name: "HTTP 429" },
    ] as const)("conserva a falha sem medição em $name", async ({ status, body, format }) => {
      const { fetcher, reads } = failAfter(status, body, cause);
      const { pending, progress, seen } = trackRead(fetcher, format);
      const error: unknown = await pending.catch((failure: unknown) => failure);
      assert.instanceOf(error, Error);
      expect(error.cause).toBe(cause);
      expect(progress.failureUsage).toBeNull();
      expect(seen).toEqual([]);
      expect(fetcher).toHaveBeenCalledOnce();
      expect(reads()).toBe(2);
    });
  });

  it.each(foreignCauses)("mede evento completo após JSON inválido com $name", async ({ cause }) => {
    const { fetcher, reads } = failAfter(
      200,
      [malformedFrame, reply("SSE") + sse({ usage: { prompt_tokens: 99 } }).trimEnd()],
      cause,
    );
    const { pending, progress, seen } = trackRead(fetcher, "SSE");
    const error: unknown = await pending.catch((failure: unknown) => failure);
    assert.instanceOf(error, Error);
    expect(error.cause).toBe(cause);
    expect(error).not.toHaveProperty("partialBody");
    expect(String(error) + JSON.stringify(error)).not.toContain(secret);
    expect(progress).toMatchObject({ submitted: true, failureUsage: measured });
    expect(seen).toEqual([]);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(reads()).toBe(3);
  });

  it.each([
    { name: "erro congelado no mesmo contexto", cause: Object.freeze(new Error("socket reset")) },
    ...foreignCauses,
  ])("isola medições concorrentes com o mesmo $name", async ({ cause }) => {
    const results = await Promise.all(
      [12, 8, null].map(async (promptTokens) => {
        const body = JSON.stringify({
          usage: { prompt_tokens: promptTokens, completion_tokens: 4 },
        });
        const { fetcher, reads } = failAfter(
          200,
          promptTokens === null ? body.slice(0, -1) : body,
          cause,
        );
        const { pending, progress } = trackRead(fetcher, "JSON");
        const error: unknown = await pending.catch((failure: unknown) => failure);
        assert.instanceOf(error, Error);
        if (cause instanceof Error) expect(error).toBe(cause);
        else expect(error.cause).toBe(cause);
        expect(fetcher).toHaveBeenCalledOnce();
        expect(reads()).toBe(2);
        return progress.failureUsage;
      }),
    );
    expect(results).toEqual([measured, { ...measured, inputTokens: 8 }, null]);
  });

  it.each([
    { format: "JSON", cause: foreignCauses[0].cause },
    { format: "SSE", cause: foreignCauses[1].cause },
  ] as const)("registra falha e medição de $format após uma escrita", async ({ format, cause }) => {
    let posts = 0;
    const fetcher: typeof fetch = async (...args) => {
      posts += 1;
      const response = await fetch(...args);
      if (posts === 1) return response;
      const body = await response.text();
      return failAfter(response.status, body, cause).fetcher(...args);
    };
    const result = await runLocalChat(format, "normal", "comprimento", true, fetcher);
    expect(result.code).toBe(1);
    expect(posts).toBe(2);
    expect(result.requests).toHaveLength(2);
    expect(result.posts).toBe(2);
    expect(result.history).toEqual([]);
    expect(result.stdout + result.stderr).not.toMatch(/segredo-remoto|resposta-final/u);
    expect(result.stderr).toContain("CHAT_EFFECT_PROVIDER_FAILED");
    expect(readFileSync(join(result.root, path), "utf8")).toBe("42");
    expect(result.stored).toEqual({ input_tokens: 24n, output_tokens: 8n, api_call_count: 2n });
    if (format === "JSON")
      expect(JSON.parse(result.stdout)).toMatchObject({
        completed: false,
        output: null,
        delivery_status: "failed",
        api_calls: 2,
        usage_total: { input_tokens: 24, output_tokens: 8 },
      });
  });

  it("não repete a leitura interrompida se a causa citar stream_options", async () => {
    const cause = Object.freeze(new Error("socket reset while reading stream_options"));
    const { fetcher } = failAfter(200, reply("SSE"), cause);
    const seen: string[] = [];
    await expect(
      client("http://127.0.0.1:9/v1", {
        http: new NativeChatHttpPort(fetcher),
      }).stream(kwargs, { onText: (delta) => seen.push(delta) }),
    ).rejects.toBe(cause);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(seen).toEqual([]);
    expect(chatFailureUsage(cause)).toEqual(measured);
  });

  it.each(
    (["JSON", "SSE"] as const).flatMap((format) =>
      framing.flatMap((frame) => [false, true].map((write) => ({ format, frame, write }))),
    ),
  )(
    "registra a queda do fetch real em $format por $frame com escrita=$write",
    async ({ format, frame, write }) => {
      const result = await runLocalChat(format, "queda", frame, write, fetch);
      const calls = write ? 2 : 1;
      expect(result.code).toBe(1);
      expect(result.requests).toHaveLength(calls);
      expect(result.posts).toBe(calls);
      expect(result.stdout + result.stderr).not.toMatch(/segredo-remoto|segunda escrita/u);
      expect(result.stderr).toContain(write ? "CHAT_EFFECT_PROVIDER_FAILED" : "terminated");
      expect(result.history).toEqual([]);
      expect(readdirSync(result.root).filter((name) => name !== ".lohra")).toEqual(
        write ? [path] : [],
      );
      if (write) expect(readFileSync(join(result.root, path), "utf8")).toBe("42");
      if (format === "JSON")
        expect(JSON.parse(result.stdout)).toMatchObject({
          completed: false,
          output: null,
          delivery_status: "failed",
          api_calls: calls,
          usage_total: { input_tokens: 12 * calls, output_tokens: 4 * calls },
        });
      expect(result.stored).toEqual({
        input_tokens: BigInt(12 * calls),
        output_tokens: BigInt(4 * calls),
        api_call_count: BigInt(calls),
      });
    },
  );
});

describe("medição antes do prazo (#1237)", () => {
  const first = sse({
    usage: {
      ...usage,
      prompt_tokens_details: { cached_tokens: 2 },
      completion_tokens_details: { reasoning_tokens: 3 },
    },
  });
  it.each([
    {
      name: "repetida",
      body: first.repeat(2),
      expected: { ...measured, inputTokens: 10, cacheReadTokens: 2, reasoningTokens: 3 },
    },
    {
      name: "com atualização parcial e cauda interrompida",
      body: first + sse({ usage: { completion_tokens: 5 } }) + 'data: {"usage":{"prompt_tokens":99',
      expected: {
        ...measured,
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 2,
        reasoningTokens: 3,
      },
    },
    {
      name: "com zero explícito",
      body:
        first +
        sse({
          usage: {
            prompt_tokens: 0,
            completion_tokens: 0,
            cached_tokens: 0,
            completion_tokens_details: { reasoning_tokens: 0 },
          },
        }),
      expected: { ...measured, inputTokens: 0, outputTokens: 0 },
    },
    {
      name: "com atualização vazia e evento não delimitado",
      body: first + sse({ usage: {} }) + sse({ usage: { completion_tokens: 99 } }).trimEnd(),
      expected: { ...measured, inputTokens: 10, cacheReadTokens: 2, reasoningTokens: 3 },
    },
    {
      name: "parcial como única medição",
      body: sse({ usage: { completion_tokens: 4 } }),
      expected: { ...measured, inputTokens: 0, incomplete: true },
    },
    {
      name: "num JSON sem fechar",
      body: '{"usage":{"prompt_tokens":12,"completion_tokens":4},"choices":[',
      expected: null,
    },
    { name: "ausente", body: sse({ choices: [{ delta: { content: secret } }] }), expected: null },
  ])("$name no leitor alternativo", async ({ body, expected }) => {
    const fetcher: typeof fetch = vi.fn(async () => {
      await Promise.resolve();
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(body));
          },
        }),
      );
    });
    const seen: string[] = [];
    const failure: unknown = await client("http://127.0.0.1:9/v1", {
      http: new NativeChatHttpPort(fetcher),
    })
      .stream(kwargs, { onText: (delta) => seen.push(delta) })
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ message: "REQUEST_TIMEOUT" });
    expect(failure).not.toHaveProperty("partialBody");
    expect(JSON.stringify(failure)).not.toContain(secret);
    expect(seen).toEqual([]);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(chatFailureUsage(failure)).toEqual(expected);
  });

  it("o cancelamento do chamador conserva seu caminho, inclusive com a mensagem do prazo", async () => {
    const cancel = new AbortController();
    const reason = new Error("REQUEST_TIMEOUT");
    const { baseUrl, requests } = await localServer((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(sse({ choices: [{ delta: { content: text } }], usage }));
      setTimeout(() => {
        cancel.abort(reason);
      }, 25);
    });
    const seen: string[] = [];
    const error: unknown = await client(baseUrl)
      .stream(kwargs, { onText: (delta) => seen.push(delta) }, cancel.signal)
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(StreamAbortedError);
    expect(error).toMatchObject({ cause: reason, partial: { usage: measured, text } });
    expect(seen).toEqual([text]);
    expect(chatFailureUsage(error)).toBeNull();
    expect(requests).toHaveLength(1);
  });

  it("mantém o erro de limite mesmo com medição anterior legível", async () => {
    const { baseUrl, requests } = await localServer((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(sse({ usage }));
      setTimeout(() => response.end(secret.repeat(30)), 25);
    });
    const error: unknown = await client(baseUrl, { maxResponseBytes: 128 })
      .stream(kwargs)
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ResponseTooLargeError);
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(chatFailureUsage(error)).toBeNull();
    expect(requests).toHaveLength(1);
  });
});

describe("limites da recuperação de uso (#1237)", () => {
  it.each(["queda", "prazo"] as const)(
    "conserva o tratamento de um HTTP 429 interrompido por %s",
    async (mode) => {
      const { baseUrl, requests } = await localServer((response) => {
        response.writeHead(429, { "transfer-encoding": "chunked" });
        response.write(sse({ error: { message: secret }, usage }));
        if (mode === "queda") setTimeout(() => response.destroy(), 25);
      });
      const failure: unknown = await client(baseUrl)
        .stream(kwargs)
        .catch((error: unknown) => error);
      assert.instanceOf(failure, Error);
      expect(failure.message).toContain(
        mode === "prazo" ? "REQUEST_TIMEOUT" : "incomplete chunked read",
      );
      expect(chatFailureUsage(failure)).toEqual(mode === "prazo" ? null : measured);
      expect(JSON.stringify(failure)).not.toContain(secret);
      expect(requests).toHaveLength(1);
    },
  );

  it.each(["queda", "prazo", "normal"] as const)(
    "mantém o HTTP 429 com JSON separado da medição recuperada em %s",
    async (mode) => {
      const body = JSON.stringify({ error: { code: "rate_limit" }, usage });
      const { baseUrl, requests } = await localServer((response) => {
        response.writeHead(429, {
          "transfer-encoding": "chunked",
          "content-type": "application/json",
        });
        if (mode === "normal") {
          response.end(body);
          return;
        }
        response.write(body);
        if (mode === "queda") setTimeout(() => response.destroy(), 25);
      });
      const failure: unknown = await client(baseUrl, { maxRetries: 0 })
        .create(kwargs)
        .catch((error: unknown) => error);
      assert.instanceOf(failure, Error);
      if (mode === "normal") expect(failure).toMatchObject({ statusCode: 429, code: "rate_limit" });
      else
        expect(failure.message).toContain(
          mode === "prazo" ? "REQUEST_TIMEOUT" : "incomplete chunked read",
        );
      expect(chatFailureUsage(failure)).toBeNull();
      expect(requests).toHaveLength(1);
    },
  );

  it("preserva o erro de prazo antes dos cabeçalhos sem medição", async () => {
    const { baseUrl, requests } = await localServer(() => {});
    const failure: unknown = await client(baseUrl)
      .stream(kwargs)
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ message: "REQUEST_TIMEOUT" });
    expect(chatFailureUsage(failure)).toBeNull();
    expect(requests).toHaveLength(1);
  });
});
