import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { ClientPool } from "../src/agent/client-pool.js";
import { AnthropicMessagesModel } from "../src/conversation/provider-model.js";
import { createChildRunner } from "../src/orchestration/child-runner.js";
import { getProviderProfile } from "../src/providers/index.js";
import { openStateDatabase, SessionRepository } from "../src/state/index.js";
import {
  AnthropicMessagesClient,
  AnthropicMessagesTransport,
  type ChatHttpRequest,
} from "../src/transports/index.js";
import { leafFailure } from "../src/workflow/leaf-diagnostics.js";

const automaticOnly = ["claude-sonnet-5-5", "claude-sonnet-5-6", "claude-opus-5-5"];
const supportsForced = ["claude-haiku-5-5", "claude-opus-4-8"];
const schema = { type: "object", properties: { ok: { type: "boolean" } } };
const forcedTool = { name: "StructuredOutput", schema };
const messages = [{ role: "user", content: "PRIVATE" }];
const tools = [
  { type: "function", function: { name: "PRIVATE_TOOL", description: "", parameters: schema } },
] as const;
const transport = new AnthropicMessagesTransport();

function fixture() {
  const requests: ChatHttpRequest[] = [];
  const client = new AnthropicMessagesClient({
    baseUrl: "https://fixture.invalid",
    apiKey: "PRIVATE_KEY",
    transport,
    http: {
      post(request) {
        requests.push(request);
        const forced = Object.hasOwn(JSON.parse(request.body) as object, "tool_choice");
        const block = forced
          ? { type: "tool_use", id: "call_1", name: "StructuredOutput", input: { ok: true } }
          : { type: "text", text: "fim" };
        const events = [
          { type: "content_block_start", index: 0, content_block: block },
          { type: "message_delta", delta: { stop_reason: forced ? "tool_use" : "end_turn" } },
          { type: "message_stop" },
        ];
        return Promise.resolve({
          status: 200,
          headers: new Headers({ "content-type": "text/event-stream" }),
          body: new TextEncoder().encode(
            events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
          ),
        });
      },
    },
  });
  return { client, requests };
}

async function runChild(model: string, forced: boolean) {
  const profile = getProviderProfile("anthropic");
  if (!profile) throw new Error("Perfil Anthropic ausente");
  const { client, requests } = fixture();
  const home = mkdtempSync(join(tmpdir(), "anthropic-ferramentas-"));
  const state = openStateDatabase(join(home, "state.db"));
  try {
    const sessions = new SessionRepository(state.database, () => 1, state.ftsEnabled);
    sessions.createSession({ id: "parent", source: "gateway" });
    const baseDispatch = vi.fn(() => Promise.resolve("PRIVATE"));
    const runner = createChildRunner({
      sessions,
      parentSessionId: "parent",
      clientPool: new ClientPool(profile, client, { home, environment: {} }),
      baseDispatch,
      parentToolDefinitions: tools,
      defaultModel: "claude-opus-4-8",
      cwd: home,
      idSource: () => "id",
      clock: () => 1,
      childMaxIterations: 3,
    });
    const result = await runner(
      "child",
      { model, prompt: "PRIVATE", ...(forced ? { toolLess: true, forcedTool } : {}) },
      "PRIVATE_SYSTEM",
      () => [],
      new AbortController().signal,
    );
    expect(baseDispatch).not.toHaveBeenCalled();
    return { result, requests, session: sessions.getSession("child") };
  } finally {
    state.close();
    rmSync(home, { recursive: true, force: true });
  }
}

describe("Anthropic Messages e o contrato da folha (#1150)", () => {
  it.each(automaticOnly)(
    "barra escolha obrigatória em %s antes de abrir a sessão",
    async (model) => {
      const { result, requests, session } = await runChild(model, true);
      expect(requests).toHaveLength(0);
      expect(session).toBeNull();
      expect(result).toMatchObject({
        status: "error",
        errorKind: "tool_choice_unsupported",
        model,
        provider: "anthropic",
        tokensIn: 0,
        tokensOut: 0,
        retryAfter: null,
      });
      const fault = leafFailure("n", {
        status: "failed",
        output: result.output,
        errorKind: result.errorKind,
      });
      expect(fault).toContain(model);
      expect(fault).toMatch(/tool_choice.*claude-haiku-5-5/u);
      expect(fault).not.toMatch(/PRIVATE|omitted/u);
    },
  );

  it.each(automaticOnly)(
    "também recusa a escolha direta em %s, sem citar dados da chamada",
    (model) => {
      const build = () =>
        transport.buildKwargs({ model, messages, tools, toolChoice: "PRIVATE_TOOL" });
      expect(build).toThrow(model);
      expect(build).toThrow(/tool_choice.*claude-haiku-5-5/u);
      expect(build).not.toThrow(/PRIVATE/u);
    },
  );

  it.each(automaticOnly)("mantém as ferramentas em auto em %s", async (model) => {
    const { result, requests } = await runChild(model, false);
    expect(result.status).toBe("complete");
    expect(requests).toHaveLength(1);
    const body = JSON.parse(requests[0]?.body ?? "") as object;
    expect(body).toMatchObject({ model, tools: [{ name: "PRIVATE_TOOL" }] });
    expect(body).not.toHaveProperty("tool_choice");
    expect(body).not.toHaveProperty("temperature");
  });

  it.each(supportsForced)("preserva StructuredOutput na primeira chamada de %s", async (model) => {
    const { result, requests } = await runChild(model, true);
    expect(result.status).toBe("complete");
    expect(result.toolCalls).toMatchObject([
      { name: "StructuredOutput", arguments: '{"ok":true}' },
    ]);
    expect(requests).toHaveLength(2);
    expect(JSON.parse(requests[0]?.body ?? "")).toMatchObject({
      model,
      tools: [{ name: "StructuredOutput", input_schema: schema }],
      tool_choice: { type: "tool", name: "StructuredOutput" },
    });
    expect(JSON.parse(requests[1]?.body ?? "")).not.toHaveProperty("tool_choice");
  });

  it.each([...automaticOnly, ...supportsForced])(
    "valida a temperatura de %s antes de enviar",
    async (model) => {
      const { client, requests } = fixture();
      const adapter = new AnthropicMessagesModel(client, true);
      const request = {
        model,
        messages,
        tools,
        system: "PRIVATE_SYSTEM",
        signal: new AbortController().signal,
        effort: null,
        maxTokens: null,
      };
      for (const temperature of [0, 0.25]) {
        await expect(async () => adapter.complete({ ...request, temperature })).rejects.toThrow(
          /--temperature/u,
        );
      }
      expect(requests).toHaveLength(0);
      await adapter.complete({ ...request, temperature: 1 });
      expect(requests[0]?.headers["anthropic-version"]).toBe("2023-06-01");
      expect(JSON.parse(requests[0]?.body ?? "")).toMatchObject({ model, temperature: 1 });
    },
  );

  it.each(["claude-sonnet-4-6", "claude-sonnet-5-5-custom"])(
    "não presume restrições de %s",
    (model) => {
      expect(
        transport.buildKwargs({
          model,
          messages,
          tools,
          temperature: 0,
          toolChoice: "PRIVATE_TOOL",
        }),
      ).toMatchObject({
        model,
        temperature: 0,
        tool_choice: { type: "tool", name: "PRIVATE_TOOL" },
      });
    },
  );
});
