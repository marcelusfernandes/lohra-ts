import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runCli } from "../src/cli.js";
import { RegistryToolDispatcher } from "../src/tools/index.js";
import { NativeChatHttpPort } from "../src/transports/index.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lohra-chat-falha-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function reply(status: number, body: unknown) {
  return {
    status,
    headers: new Headers({ "content-type": "application/json" }),
    body: Buffer.from(JSON.stringify(body)),
  };
}

const failure = { error: { message: "falha controlada", type: "bad_request" } };

function tool(id: string, name: string, args: string, inputTokens: number) {
  return reply(200, {
    choices: [
      {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{ id, type: "function", function: { name, arguments: args } }],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: inputTokens, completion_tokens: 3 },
  });
}

async function chat(reserved = false) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(
    ["chat", "--no-input", "--json", "--provider", "openrouter", "registre e confira"],
    {
      cwd: root,
      environment: {
        HOME: root,
        LOHRA_HOME: join(root, ".lohra"),
        LOHRA_PROVIDER_BASE_URL: "http://127.0.0.1:1/v1",
        OPENROUTER_API_KEY: "fake",
      },
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    },
  );
  const envelope: unknown = JSON.parse(stdout.join(""));
  const error = reserved
    ? "CHAT_EFFECT_PROVIDER_FAILED (unknown, HTTP 400)"
    : `Error code: 400 - ${JSON.stringify(failure)}`;
  expect(code).toBe(1);
  expect(stderr.join("")).toContain(error);
  expect(envelope).toMatchObject({
    completed: false,
    error,
    output: null,
    stop_reason: null,
    usage: null,
  });
  return envelope;
}

describe("chat com falha do provedor (#1139)", () => {
  it("preserva o contrato se a primeira chamada falhar", async () => {
    const post = vi
      .spyOn(NativeChatHttpPort.prototype, "post")
      .mockResolvedValue(reply(400, failure));
    expect(await chat()).toMatchObject({ api_calls: 1, tool_calls: [], usage_total: null });
    expect(post).toHaveBeenCalledOnce();
  });

  it("informa os efeitos em ordem e o consumo anterior sem repetir ferramentas", async () => {
    const path = join(root, "recibo.txt");
    const content = "confirmado";
    const write = JSON.stringify({ path, content });
    const read = JSON.stringify({ path });
    const dispatch = vi.spyOn(RegistryToolDispatcher.prototype, "dispatch");
    const post = vi
      .spyOn(NativeChatHttpPort.prototype, "post")
      .mockResolvedValueOnce(tool("gravar", "write_file", write, 12))
      .mockResolvedValueOnce(tool("ler", "read_file", read, 20))
      .mockResolvedValue(reply(400, failure));

    const envelope = await chat(true);
    expect(readFileSync(path, "utf8")).toBe(content);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenCalledTimes(3);
    const request = JSON.parse(post.mock.calls[2]?.[0].body ?? "{}") as { messages: unknown[] };
    expect(request.messages.at(-1)).toMatchObject({
      role: "tool",
      content: expect.stringContaining(content) as unknown,
    });
    expect(envelope).toMatchObject({
      api_calls: 3,
      tool_calls: [
        {
          id: "gravar",
          name: "write_file",
          arguments: write,
          result: JSON.stringify({ ok: true, bytes_written: Buffer.byteLength(content), path }),
        },
        {
          id: "ler",
          name: "read_file",
          arguments: read,
          result: expect.stringContaining(content) as unknown,
        },
      ],
      usage_total: { input_tokens: 32, output_tokens: 6 },
    });
  });
});
