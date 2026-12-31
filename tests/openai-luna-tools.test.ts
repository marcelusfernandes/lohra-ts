import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { runCli } from "../src/cli.js";
import { RegistryToolDispatcher } from "../src/tools/index.js";
import {
  createChatCompletionsClient,
  type ChatHttpRequest,
  type ChatKwargs,
} from "../src/transports/index.js";

const luna = "gpt-6-luna";
const tools = [{ type: "function", function: { name: "write_file" } }];

describe("Luna na API OpenAI (#1148)", () => {
  it("separa o título e confirma uma única escrita nos dois POSTs da tarefa", async () => {
    const root = mkdtempSync(join(tmpdir(), "lohra-luna-"));
    const dispatch = vi.spyOn(RegistryToolDispatcher.prototype, "dispatch");
    const posts: ChatKwargs[] = [];
    const server = createServer((req, res) => {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        raw += chunk;
      });
      req.on("end", () => {
        const body = JSON.parse(raw) as ChatKwargs;
        const n = posts.push(body);
        const title = n === 1;
        res.setHeader("content-type", "application/json");
        if (
          req.method !== "POST" ||
          req.url !== "/v1/chat/completions" ||
          n > 3 ||
          body.model !== luna ||
          "max_tokens" in body ||
          body.max_completion_tokens !== (title ? 32 : 16000) ||
          (!title && body.reasoning_effort !== "none")
        ) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: { message: "contrato Luna incompatível" } }));
          return;
        }
        const call = {
          id: "receipt",
          type: "function",
          function: {
            name: "write_file",
            arguments: JSON.stringify({ path: join(root, "receipt.txt"), content: "feito" }),
          },
        };
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: n === 2 ? "tool_calls" : "stop",
                message:
                  n === 2
                    ? { role: "assistant", content: null, tool_calls: [call] }
                    : { role: "assistant", content: title ? "título" : "confirmado" },
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 2 },
          }),
        );
      });
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("porta local ausente");
      const stdout: string[] = [];
      const code = await runCli(
        ["chat", "--no-input", "--json", "--provider", "openai", "grave um recibo"],
        {
          cwd: root,
          environment: {
            HOME: root,
            LOHRA_HOME: join(root, ".lohra"),
            LOHRA_PROVIDER_BASE_URL: `http://127.0.0.1:${String(address.port)}/v1`,
            OPENAI_API_KEY: "fixture",
          },
          stdout: (line) => stdout.push(line),
          stderr: () => undefined,
        },
      );
      expect(code).toBe(0);
      expect(posts).toHaveLength(3);
      expect(posts[0]).not.toHaveProperty("tools");
      for (const body of posts.slice(1)) {
        expect(body.tools).toContainEqual(
          expect.objectContaining({
            function: expect.objectContaining({ name: "write_file" }) as unknown,
          }),
        );
      }
      const messages = posts[2]?.messages as ChatKwargs[];
      expect(messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "receipt" });
      expect(JSON.parse(String(messages.at(-1)?.content))).toMatchObject({ ok: true });
      expect(dispatch).toHaveBeenCalledOnce();
      expect(readFileSync(join(root, "receipt.txt"), "utf8")).toBe("feito");
      expect(JSON.parse(stdout.join(""))).toMatchObject({
        completed: true,
        error: null,
        model: luna,
        output: "confirmado",
        api_calls: 2,
        aux_calls: 1,
        cost: null,
        tool_calls: [{ id: "receipt", name: "write_file" }],
      });
    } finally {
      dispatch.mockRestore();
      server.closeAllConnections();
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  function harness(provider = "oai") {
    const post = vi.fn((_request: ChatHttpRequest) =>
      Promise.resolve({
        status: 200,
        headers: new Headers(),
        body: Buffer.from(
          JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }),
        ),
      }),
    );
    const client = createChatCompletionsClient(
      provider,
      { OPENAI_API_KEY: "fixture", OPENROUTER_API_KEY: "fixture" },
      { http: { post } },
    );
    return { client, post };
  }

  it.each(["create", "stream"] as const)(
    "recusa esforço explícito incompatível antes do HTTP em %s",
    async (mode) => {
      const { client, post } = harness();
      await expect(
        client[mode]({ model: luna, tools, reasoning_effort: "medium" }),
      ).rejects.toThrow(/reasoning_effort.*none/u);
      expect(post).not.toHaveBeenCalled();
    },
  );

  it("respeita esforço none e o limite moderno sem criar um segundo limite", async () => {
    const { client, post } = harness();
    const body = { model: luna, tools, reasoning_effort: "none", max_completion_tokens: 950 };
    await client.create(body);
    expect(JSON.parse(post.mock.calls[0]?.[0].body ?? "")).toEqual(body);
  });

  it("mantém escolha explícita sem ferramenta e preserva o objeto de entrada", async () => {
    const { client, post } = harness();
    const body = Object.freeze({ model: luna, max_tokens: 1200, reasoning_effort: "high" });
    await client.create(body);
    expect(JSON.parse(post.mock.calls[0]?.[0].body ?? "")).toEqual({
      model: luna,
      max_completion_tokens: 1200,
      reasoning_effort: "high",
    });
  });

  it.each([
    ["openrouter", luna],
    ["openrouter", "openai/" + luna],
    ["ollama", luna],
    ["openai", "gpt-4o-mini"],
  ])("preserva %s com seleção explícita %s", async (provider, model) => {
    const { client, post } = harness(provider);
    const body = { model, tools, max_tokens: 600, reasoning_effort: "high" };
    await client.create(body);
    expect(JSON.parse(post.mock.calls[0]?.[0].body ?? "")).toEqual(body);
  });
});
