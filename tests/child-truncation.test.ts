import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ClientPool } from "../src/agent/client-pool.js";
import { createChildRunner } from "../src/orchestration/child-runner.js";
import { getProviderProfile } from "../src/providers/index.js";
import { openStateDatabase, SessionRepository } from "../src/state/index.js";
import {
  ChatCompletionsClient,
  ChatCompletionsTransport,
  type HttpResponseData,
} from "../src/transports/index.js";

function stream(delta: object, finish: string, measured = true): HttpResponseData {
  const frames: unknown[] = [{ choices: [{ delta, finish_reason: finish }] }];
  if (measured) frames.push({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 4 } });
  return {
    status: 200,
    headers: new Headers({ "content-type": "text/event-stream" }),
    body: new TextEncoder().encode(
      frames.map((f) => "data: " + JSON.stringify(f) + "\n\n").join(""),
    ),
  };
}

async function run(...queue: HttpResponseData[]) {
  const profile = getProviderProfile("openai");
  if (profile === null) throw new Error("openai fixture profile missing");
  let requests = 0;
  const client = new ChatCompletionsClient({
    baseUrl: "http://fixture.invalid/v1",
    apiKey: "fixture",
    transport: new ChatCompletionsTransport(),
    http: {
      post() {
        requests++;
        const frame = queue.shift();
        return frame ? Promise.resolve(frame) : Promise.reject(new Error("unexpected request"));
      },
    },
  });
  const root = mkdtempSync(join(tmpdir(), "lohra-length-"));
  const db = openStateDatabase(join(root, "state.db"));
  try {
    const sessions = new SessionRepository(db.database, () => 1000, db.ftsEnabled);
    sessions.createSession({ id: "parent", source: "gateway" });
    const runner = createChildRunner({
      sessions,
      parentSessionId: "parent",
      clientPool: new ClientPool(profile, client, { home: root, environment: {} }),
      baseDispatch: () => Promise.resolve("private tool data"),
      parentToolDefinitions: [
        { type: "function", function: { name: "read_file", description: "", parameters: {} } },
      ],
      defaultModel: "fixture-model",
      cwd: root,
      idSource: () => "unused",
      clock: () => 1000,
      childMaxIterations: 3,
    });
    const result = await runner(
      "child",
      { prompt: "review" },
      "SYS",
      () => [],
      new AbortController().signal,
    );
    return { result, requests, usage: sessions.usage("child") };
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

describe("child final output limit (#1078)", () => {
  it.each(["result: private answer", ""])(
    "fails length without leaking content %#",
    async (content) => {
      const { result, requests, usage } = await run(stream({ content }, "length"));
      expect(result).toMatchObject({
        status: "error",
        errorKind: "output_truncated",
        output: "response truncated at the token limit (length)",
        tokensIn: 11,
        tokensOut: 4,
        usageUncertain: false,
      });
      expect(JSON.stringify(result)).not.toContain("private");
      expect(requests).toBe(1);
      expect(usage).toMatchObject({ inputTokens: 11, outputTokens: 4, apiCallCount: 1 });
    },
  );

  it("counts all iterations once without publishing earlier tool data", async () => {
    const call = { index: 0, id: "t1", function: { name: "read_file", arguments: "{}" } };
    const { result, requests, usage } = await run(
      stream({ tool_calls: [call] }, "tool_calls"),
      stream({ content: "private answer" }, "length"),
    );
    expect(result).toMatchObject({
      status: "error",
      errorKind: "output_truncated",
      tokensIn: 22,
      tokensOut: 8,
    });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(requests).toBe(2);
    expect(usage).toMatchObject({ inputTokens: 22, outputTokens: 8, apiCallCount: 2 });
  });

  it("marks unreported usage as uncertain", async () => {
    const { result } = await run(stream({ content: "" }, "length", false));
    expect(result).toMatchObject({
      status: "error",
      errorKind: "output_truncated",
      usageUncertain: true,
    });
  });

  it.each([
    ["done", null],
    ["", "dead_turn"],
  ])("preserves normal stop %#", async (content, errorKind) => {
    const { result } = await run(stream({ content }, "stop"));
    expect(result).toMatchObject({ status: "complete", errorKind, output: content });
  });
});
