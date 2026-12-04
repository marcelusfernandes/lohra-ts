import { createHash } from "node:crypto";

import { describe, expect, it, onTestFinished } from "vitest";

import {
  ChatCompletionsModel,
  ConversationRuntime,
  SqliteConversationRepository,
} from "../src/conversation/index.js";
import { openStateDatabase, SessionRepository } from "../src/state/index.js";
import {
  ChatCompletionsClient,
  ChatCompletionsTransport,
  type ChatHttpPort,
} from "../src/transports/index.js";

const input = {
  input: "private question",
  model: "m",
  provider: "openrouter",
  cwd: "/private/path",
};
const enabled = { LOHRA_OPENROUTER_TRACE: "1" };
const privateId = "contact@example.invalid/private/session";
const sessionId = (id: string) => `lohra-${createHash("sha256").update(id).digest("hex")}`;

type Reply = "tool" | "ok" | "retry";
type Body = {
  session_id?: string;
  trace?: { trace_id: string; trace_name: string; generation_name: string };
  stream?: boolean;
};

// Capture the serialized request after the real transport has applied stream and retry options.
function fixture(replies: Reply[]) {
  const state = openStateDatabase(":memory:", { journalMode: (_, mode) => mode });
  onTestFinished(() => {
    state.close();
  });
  const sessions = new SessionRepository(state.database, () => 1000, state.ftsEnabled);
  const repository = new SqliteConversationRepository(sessions);
  const bodies: Body[] = [];
  const http: ChatHttpPort = {
    post({ body }) {
      const request = JSON.parse(body) as Body;
      bodies.push(request);
      const reply = replies.shift();
      if (reply === undefined) throw new Error("unexpected HTTP request");
      const tool = {
        id: "call",
        type: "function",
        function: { name: "private_tool", arguments: "{}" },
      };
      const message =
        reply === "tool" ? { content: null, tool_calls: [tool] } : { content: "answer" };
      const choice = {
        ...(request.stream ? { delta: message } : { message: { role: "assistant", ...message } }),
        finish_reason: reply === "tool" ? "tool_calls" : "stop",
      };
      const data = JSON.stringify({ choices: [choice] });
      return Promise.resolve({
        status: reply === "retry" ? 500 : 200,
        headers: new Headers({
          "content-type": request.stream ? "text/event-stream" : "application/json",
        }),
        body: new TextEncoder().encode(request.stream ? `data: ${data}\n\ndata: [DONE]\n\n` : data),
      });
    },
  };

  function runtime(
    id: string,
    environment: Readonly<Record<string, string | undefined>> = enabled,
    stream = false,
  ) {
    const client = new ChatCompletionsClient({
      apiKey: "fake-key",
      baseUrl: "http://localhost/v1",
      transport: new ChatCompletionsTransport(),
      http,
    });
    return new ConversationRuntime({
      repository,
      transport: new ChatCompletionsModel(client, stream),
      environment,
      promptSnapshot: () => "system",
      idSource: () => id,
      clock: () => 1000,
      minKeepMessages: 2,
      toolDispatcher: {
        dispatch: () =>
          Promise.resolve({ role: "tool", tool_call_id: "call", content: "private result" }),
      },
    });
  }
  return { runtime, bodies, repository };
}

function correlation(body: Body | undefined, id: string, generation: string) {
  expect(body?.session_id).toBe(sessionId(id));
  expect(body?.trace?.trace_id).toMatch(/^[0-9a-f]{32}$/u);
  expect(body?.trace).toEqual({
    trace_id: body?.trace?.trace_id,
    trace_name: "lohra.turn",
    generation_name: `lohra.${generation}`,
  });
  return body?.trace?.trace_id;
}

describe("OpenRouter Broadcast sessions", () => {
  it("correlates a tool loop and retry, then starts a fresh trace on a streaming resume", async () => {
    const { runtime, bodies } = fixture(["retry", "tool", "ok", "ok"]);
    const first = await runtime(privateId).runTurn(input);
    await runtime("unused", enabled, true).runTurn({ ...input, sessionId: first.sessionId });
    expect(bodies).toHaveLength(4);
    expect(bodies[0]).toEqual(bodies[1]);
    const trace = correlation(bodies[1], privateId, "generation.1");
    expect(correlation(bodies[2], privateId, "generation.2")).toBe(trace);
    expect(bodies[3]?.stream).toBe(true);
    expect(correlation(bodies[3], privateId, "generation.1")).not.toBe(trace);
  });

  it("isolates concurrent sessions across a tool round trip", async () => {
    const { runtime, bodies } = fixture(["tool", "ok", "ok"]);
    await Promise.all([runtime("a").runTurn(input), runtime("b").runTurn(input)]);
    const trace = correlation(bodies[0], "a", "generation.1");
    expect(correlation(bodies[1], "b", "generation.1")).not.toBe(trace);
    expect(correlation(bodies[2], "a", "generation.2")).toBe(trace);
  });

  it("names default compaction separately on the same trace", async () => {
    const { runtime, bodies, repository } = fixture(["ok", "ok"]);
    repository.createSession({ id: "s", systemPrompt: "system", model: "m", cwd: "/tmp" });
    for (let i = 0; i < 20; i++) {
      repository.commitTurn({
        sessionId: "s",
        user: { role: "user", content: "x".repeat(2000) },
        assistant: { role: "assistant", content: "y".repeat(2000) },
        usage: null,
        cost: null,
        apiCalls: 1,
      });
    }
    await runtime("unused", { ...enabled, LOHRA_CONTEXT_WINDOW: "2000" }).runTurn({
      ...input,
      sessionId: "s",
    });
    const trace = correlation(bodies[0], "s", "summary.1");
    expect(correlation(bodies[1], "s", "generation.1")).toBe(trace);
  });

  it.each([
    ["openrouter", undefined],
    ["openrouter", "0"],
    ["openrouter", "true"],
    ["ollama", "1"],
    ["openai", "1"],
  ] as const)("preserves the old payload for %s with flag %s", async (provider, flag) => {
    const { runtime, bodies } = fixture(["ok"]);
    await runtime("s", { LOHRA_OPENROUTER_TRACE: flag }).runTurn({ ...input, provider });
    expect(bodies).toEqual([
      {
        model: input.model,
        messages: [
          { role: "system", content: "system" },
          { role: "user", content: input.input },
        ],
      },
    ]);
  });
});
