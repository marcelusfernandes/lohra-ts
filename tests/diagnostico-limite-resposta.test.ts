import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { RegistryToolDispatcher } from "../src/tools/index.js";
import {
  ChatCompletionsClient,
  ChatCompletionsTransport,
  NativeChatHttpPort,
  ResponsesClient,
  ResponsesTransport,
} from "../src/transports/index.js";

const limit = 4_000_000;
const diagnostic = {
  code: "RESPONSE_TOO_LARGE",
  phase: "response_body",
  limitBytes: limit,
  observedBytesAtLeast: limit + 1,
};
const json = JSON.stringify({
  choices: [{ message: { role: "assistant", content: "olá" }, finish_reason: "stop" }],
});
const sse = [
  'data: {"type":"response.output_text.delta","delta":"olá"}',
  'data: {"type":"response.reasoning_summary_text.delta","delta":"private-thought"}',
  'data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"olá"}]}]}}',
  "",
].join("\n\n");

function padded(body: string, bytes: number) {
  return body + " ".repeat(bytes - Buffer.byteLength(body));
}

async function withServer(bodies: string[], run: (baseUrl: string) => Promise<void>) {
  const posts: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    const body = bodies[posts.length] ?? "{}";
    posts.push(req.method ?? "");
    res.setHeader(
      "Content-Type",
      body.startsWith("data:") ? "text/event-stream" : "application/json",
    );
    res.write(body.slice(0, 12));
    res.write(body.slice(12, -1));
    res.end(body.slice(-1));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing port");
    await run(`http://127.0.0.1:${String(address.port)}/v1`);
    expect(posts).toEqual(bodies.map(() => "POST"));
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

for (const path of ["fetch", "http"]) {
  it.each(["JSON", "Codex SSE"])(
    `${path}: %s aceita o teto e rejeita o próximo byte sem replay`,
    async (format) => {
      const body = format === "JSON" ? json : sse;
      await withServer([padded(body, limit), padded(body, limit + 1)], async (baseUrl) => {
        const http = new NativeChatHttpPort(path === "fetch" ? fetch : undefined);
        const client =
          format === "JSON"
            ? new ChatCompletionsClient({
                baseUrl,
                http,
                apiKey: "fake-secret",
                transport: new ChatCompletionsTransport(),
              })
            : new ResponsesClient({
                baseUrl,
                http,
                token: "fake-secret",
                accountId: "fake-account",
                transport: new ResponsesTransport(),
              });
        const args = { model: "fake", input: [], messages: [] };
        expect(await client.create(args)).toMatchObject({ content: "olá" });
        const error: unknown = await client.create(args).catch((reason: unknown) => reason);
        expect(error).toBeInstanceOf(Error);
        expect(error).toMatchObject({ message: diagnostic.code, ...diagnostic });
        expect(JSON.parse(JSON.stringify(error))).toEqual(diagnostic);
      });
    },
  );
}

it("chat informa o corte no segundo POST sem repetir a escrita nem perder o uso anterior", async () => {
  const root = mkdtempSync(join(tmpdir(), "lohra-limit-"));
  const path = join(root, "recibo.txt");
  const write = { name: "write_file", arguments: JSON.stringify({ path, content: "confirmado" }) };
  const first = JSON.stringify({
    choices: [
      {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "gravar", type: "function", function: write }],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 12, completion_tokens: 3 },
  });
  const dispatch = vi.spyOn(RegistryToolDispatcher.prototype, "dispatch");
  try {
    await withServer([first, padded(json, limit + 1)], async (baseUrl) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runCli(
        ["chat", "--no-input", "--json", "--provider", "openrouter", "registre"],
        {
          cwd: root,
          environment: {
            HOME: root,
            LOHRA_HOME: join(root, ".lohra"),
            LOHRA_PROVIDER_BASE_URL: baseUrl,
            OPENROUTER_API_KEY: "fake-secret",
          },
          stdout: (line) => stdout.push(line),
          stderr: (line) => stderr.push(line),
        },
      );
      expect(code).toBe(1);
      expect(dispatch).toHaveBeenCalledOnce();
      expect(readFileSync(path, "utf8")).toBe("confirmado");
      expect(JSON.parse(stdout.join(""))).toMatchObject({
        completed: false,
        error: diagnostic.code,
        transport_diagnostic: {
          code: diagnostic.code,
          phase: diagnostic.phase,
          limit_bytes: limit,
          observed_bytes_at_least: limit + 1,
        },
        api_calls: 2,
        tool_calls: [{ id: "gravar", name: write.name }],
        usage: null,
        usage_total: { input_tokens: 12, output_tokens: 3 },
        output: null,
        reasoning: null,
      });
      expect(stderr.join("")).toContain("response_body");
      expect([...stdout, ...stderr].join("")).not.toMatch(/fake-secret|olá/u);
    });
  } finally {
    dispatch.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

it("chat em texto informa o limite e o volume mínimo se o primeiro POST excede o teto", async () => {
  const root = mkdtempSync(join(tmpdir(), "lohra-limit-"));
  try {
    await withServer([padded(json, limit + 1)], async (baseUrl) => {
      const stderr: string[] = [];
      const code = await runCli(["chat", "--no-input", "--provider", "openrouter", "teste"], {
        cwd: root,
        environment: {
          HOME: root,
          LOHRA_HOME: join(root, ".lohra"),
          LOHRA_PROVIDER_BASE_URL: baseUrl,
          OPENROUTER_API_KEY: "fake-secret",
        },
        stdout: () => undefined,
        stderr: (line) => stderr.push(line),
      });
      expect(code).toBe(1);
      expect(stderr.join("")).toContain(
        "RESPONSE_TOO_LARGE (response_body: limit=4000000 bytes, observed>=4000001 bytes)",
      );
      expect(stderr.join("")).not.toMatch(/fake-secret|olá/u);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
