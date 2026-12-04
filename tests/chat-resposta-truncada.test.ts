import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runCli } from "../src/cli.js";
import { RegistryToolDispatcher } from "../src/tools/index.js";
import { NativeChatHttpPort } from "../src/transports/index.js";

const truncated = "response truncated at the token limit (length)";
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lohra-chat-length-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

async function chat(...args: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(["chat", "--no-input", ...args, "continue"], {
    cwd: root,
    environment: {
      HOME: root,
      LOHRA_HOME: join(root, ".lohra"),
      LOHRA_PROVIDER_BASE_URL: "http://127.0.0.1:1/v1",
      OPENROUTER_API_KEY: "fake",
      OPENAI_API_KEY: "fake",
    },
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  return { code, stdout: stdout.join(""), stderr: stderr.join("") };
}

function completion(finishReason: string, content: string | null, toolCalls?: unknown[]) {
  return {
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    body: Buffer.from(
      JSON.stringify({
        choices: [
          {
            message: { role: "assistant", content, tool_calls: toolCalls },
            finish_reason: finishReason,
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      }),
    ),
  };
}

describe("chat com limite de tokens (#1027)", () => {
  it.each([null, "", "texto parcial"])("sinaliza length no JSON e preserva %j", async (content) => {
    const post = vi
      .spyOn(NativeChatHttpPort.prototype, "post")
      .mockResolvedValue(completion("length", content));
    const result = await chat("--provider", "openrouter", "--json");
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      completed: false,
      stop_reason: "length",
      error: truncated,
      output: content,
      session_id: expect.stringMatching(/\S/u) as unknown,
      api_calls: 1,
    });
    expect(post).toHaveBeenCalledOnce();
  });

  it("preserva a ferramenta, o gasto e o histórico para retomada explícita", async () => {
    const path = join(root, "entrada.txt");
    writeFileSync(path, "resultado único");
    const args = JSON.stringify({ path });
    const dispatch = vi.spyOn(RegistryToolDispatcher.prototype, "dispatch");
    const post = vi
      .spyOn(NativeChatHttpPort.prototype, "post")
      .mockResolvedValueOnce(completion("stop", "Título"))
      .mockResolvedValueOnce(
        completion("tool_calls", null, [
          {
            id: "leitura",
            type: "function",
            function: { name: "read_file", arguments: args },
          },
        ]),
      )
      .mockResolvedValueOnce(completion("length", "trecho interrompido"))
      .mockResolvedValue(completion("stop", "fim"));
    const flags = ["--provider", "openai", "--model", "gpt-4o-mini", "--json"];
    const result = await chat(...flags);
    const envelope = JSON.parse(result.stdout) as { session_id: string };
    expect(result.code).toBe(1);
    expect(envelope).toMatchObject({
      completed: false,
      error: truncated,
      output: "trecho interrompido",
      stop_reason: "length",
      api_calls: 2,
      aux_calls: 1,
      usage: { input_tokens: 100, output_tokens: 10 },
      usage_total: { input_tokens: 300, output_tokens: 30 },
      cost: { usd: 0.000042 },
      session: { api_call_count: 2, input_tokens: 200, output_tokens: 20 },
      tool_calls: [
        {
          id: "leitura",
          name: "read_file",
          arguments: args,
          result: expect.stringContaining("resultado único") as unknown,
        },
      ],
    });
    expect(post).toHaveBeenCalledTimes(3);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(result.stderr).toContain(`--session ${envelope.session_id}`);

    const resumed = await chat(...flags, "--session", envelope.session_id);
    expect(resumed.code).toBe(0);
    expect(JSON.parse(resumed.stdout)).toMatchObject({
      session_id: envelope.session_id,
      completed: true,
      error: null,
      output: "fim",
      stop_reason: "stop",
    });
    expect(post).toHaveBeenCalledTimes(4);
    expect(post.mock.calls[3]?.[0].body).toContain("trecho interrompido");
    expect(post.mock.calls[3]?.[0].body).toContain("resultado único");
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it.each(["", "texto parcial"])(
    "preserva %j em texto e orienta a retomada em stderr",
    async (content) => {
      const frame = JSON.stringify({ choices: [{ delta: { content }, finish_reason: "length" }] });
      const post = vi.spyOn(NativeChatHttpPort.prototype, "post").mockResolvedValue({
        status: 200,
        headers: new Headers({ "content-type": "text/event-stream" }),
        body: Buffer.from(`data: ${frame}\n\ndata: [DONE]\n\n`),
      });
      const result = await chat("--provider", "openrouter");
      expect(result.code).toBe(1);
      expect(result.stdout).toBe(`${content}\n`);
      expect(result.stderr).toContain(`error: ${truncated}`);
      expect(result.stderr).toMatch(/session: (\S+) +\(resume with --session \1\)/u);
      expect(post).toHaveBeenCalledOnce();
    },
  );

  it("mantém o erro de chamada incompleta da ferramenta", async () => {
    vi.spyOn(NativeChatHttpPort.prototype, "post").mockResolvedValue(
      completion("tool_calls", null),
    );
    const result = await chat("--provider", "openrouter", "--json");
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      completed: false,
      error: "provider returned incomplete tool_calls",
      output: null,
      stop_reason: null,
      api_calls: 1,
    });
  });
});
