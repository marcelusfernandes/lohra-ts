import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { ClientPool } from "../src/agent/client-pool.js";
import { buildOrchestrationCore } from "../src/orchestration/chat-wiring.js";
import { getProviderProfile } from "../src/providers/index.js";
import { openStateDatabase, SessionRepository } from "../src/state/index.js";
import {
  ChatCompletionsClient,
  ChatCompletionsTransport,
  type HttpResponseData,
} from "../src/transports/index.js";

interface Request {
  tools?: { function: { name: string } }[];
  tool_choice?: { function: { name: string } };
  messages: { role: string; content: string; tool_call_id?: string }[];
}

function stream(tool: string | null, id: string): HttpResponseData {
  const delta =
    tool === null
      ? { content: "done" }
      : {
          tool_calls: [
            {
              index: 0,
              id,
              function: {
                name: tool,
                arguments: tool === "terminal" ? '{"command":"echo ok"}' : '{"answer":42}',
              },
            },
          ],
        };
  const frames = [
    { choices: [{ delta, finish_reason: tool === null ? "stop" : "tool_calls" }] },
    { choices: [], usage: { prompt_tokens: 2, completion_tokens: 1 } },
  ];
  return {
    status: 200,
    headers: new Headers({ "content-type": "text/event-stream" }),
    body: new TextEncoder().encode(
      frames.map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join(""),
    ),
  };
}

function fixture(root: string, responses: HttpResponseData[]) {
  const profile = getProviderProfile("openai");
  if (profile === null) throw new Error("openai profile missing");
  const requests: Request[] = [];
  const client = new ChatCompletionsClient({
    baseUrl: "http://child.invalid/v1",
    apiKey: "fixture",
    transport: new ChatCompletionsTransport(),
    http: {
      post(request) {
        requests.push(JSON.parse(request.body) as Request);
        const next = responses.shift();
        return next ? Promise.resolve(next) : Promise.reject(new Error("unexpected request"));
      },
    },
  });
  const db = openStateDatabase(join(root, "state.db"));
  const sessions = new SessionRepository(db.database, () => 1000, db.ftsEnabled);
  sessions.createSession({ id: "parent", source: "gateway" });
  const base = vi.fn(() => Promise.resolve("ok"));
  const core = buildOrchestrationCore({
    sessions,
    parentSessionId: "parent",
    clientPool: new ClientPool(profile, client, { home: root, environment: {} }),
    baseDispatch: base,
    defaultModel: "fixture-model",
    cwd: root,
    parentToolDefinitions: [
      { type: "function", function: { name: "terminal", description: "", parameters: {} } },
    ],
    fanout: { maxParallel: 1, maxSubsessions: 2, parentMaxIterations: 3, warnings: [] },
  });
  return { core, base, requests, db };
}

describe("tool-less child (#1074)", () => {
  it.each([true, false])("refuses forged calls across steer, schema=%s", async (schema) => {
    const root = mkdtempSync(join(tmpdir(), "lohra-tools-"));
    const responses = ["first", "retry"].flatMap((id) => [
      stream("terminal", id),
      ...(schema ? [stream("StructuredOutput", id + "-out")] : []),
      stream(null, id),
    ]);
    const { core, base, requests, db } = fixture(root, responses);
    try {
      const wrapper = vi.fn(() => Promise.resolve("unexpected effect"));
      const config = {
        prompt: "Review",
        toolLess: true,
        wrapDispatch: () => wrapper,
        ...(schema ? { forcedTool: { name: "StructuredOutput", schema: { type: "object" } } } : {}),
      };
      const { subId } = core.spawn(config);
      const prompt = core.getSubagentPrompt(subId);
      for (const attempt of ["first", "retry"]) {
        if (attempt === "retry") expect(core.steer(subId, "Again")).toEqual({ queued: false });
        const from = requests.length;
        const outcome = await core.collect(subId, true);
        expect(outcome).toMatchObject({
          kind: "settled",
          result: { status: "complete", output: "done" },
        });
        expect(wrapper).not.toHaveBeenCalled();
        expect(base).not.toHaveBeenCalled();
        expect(prompt).not.toContain("Tools available to you: terminal");
        expect(prompt).toContain("No operational tools");
        expect(prompt).toContain("needs input:");
        const turn = requests.slice(from);
        expect(turn).toHaveLength(schema ? 3 : 2);
        for (const request of turn) {
          expect(request.messages[0]?.content).toBe(prompt);
          expect(request.tools?.map((tool) => tool.function.name) ?? []).toEqual(
            schema ? ["StructuredOutput"] : [],
          );
        }
        expect(turn[0]?.tool_choice?.function.name).toBe(schema ? "StructuredOutput" : undefined);
        expect(turn[1]?.tool_choice).toBeUndefined();
        const messages = turn.at(-1)?.messages ?? [];
        const refusal = messages.find((m) => m.tool_call_id === attempt);
        expect(refusal?.content).toContain("tool_less");
        if (schema) {
          const synthetic = messages.find((m) => m.tool_call_id === attempt + "-out");
          expect(synthetic?.content).toContain('"received":true');
        }
      }
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects an operational name in a malformed forcedTool, even without a wrapper", async () => {
    const root = mkdtempSync(join(tmpdir(), "lohra-tools-"));
    const { core, base, requests, db } = fixture(root, [
      stream("terminal", "bad"),
      stream(null, "end"),
    ]);
    try {
      const config = { prompt: "Review", toolLess: true, forcedTool: { name: "terminal" } };
      const { subId } = core.spawn(config);
      expect(await core.collect(subId, true)).toMatchObject({ result: { status: "complete" } });
      expect(requests[0]).not.toHaveProperty("tools");
      expect(requests[0]).not.toHaveProperty("tool_choice");
      expect(requests[1]?.messages.at(-1)?.content).toContain("tool_less");
      expect(base).not.toHaveBeenCalled();
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the sandbox and dispatch for an ordinary child", async () => {
    const root = mkdtempSync(join(tmpdir(), "lohra-tools-"));
    const { core, base, requests, db } = fixture(root, [
      stream("terminal", "ok"),
      stream(null, "end"),
    ]);
    try {
      const wrapper = vi.fn(base);
      const { subId } = core.spawn({ prompt: "Control", wrapDispatch: () => wrapper });
      expect(await core.collect(subId, true)).toMatchObject({ result: { status: "complete" } });
      expect(requests[0]?.tools?.map((tool) => tool.function.name)).toEqual(["terminal"]);
      expect(core.getSubagentPrompt(subId)).toContain("Tools available to you: terminal");
      expect(wrapper).toHaveBeenCalledExactlyOnceWith("terminal", { command: "echo ok" });
      expect(base).toHaveBeenCalledOnce();
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
