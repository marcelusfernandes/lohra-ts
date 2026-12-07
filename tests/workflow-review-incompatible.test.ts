import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { ClientPool } from "../src/agent/client-pool.js";
import { buildOrchestrationCore } from "../src/orchestration/chat-wiring.js";
import { getProviderProfile } from "../src/providers/index.js";
import { openStateDatabase, SessionRepository } from "../src/state/index.js";
import { createChatCompletionsClient, type HttpResponseData } from "../src/transports/index.js";
import { validateSpec, WorkflowEngine } from "../src/workflow/index.js";
import { OrchestrationChildRuntime } from "../src/workflow/orchestration-runtime.js";

const reviewer = "fixture/reviewer";
const schema = {
  type: "object",
  properties: { approved: { type: "boolean" } },
  required: ["approved"],
};
const choice = { type: "function", function: { name: "StructuredOutput" } };

function refusal(message: string): HttpResponseData {
  const raw = JSON.stringify({ error: { message, prompt: "PRIVATE_PROMPT" } });
  const error = { message: "Provider returned error", metadata: { raw }, key: "PRIVATE_KEY" };
  return {
    status: 400,
    headers: new Headers({ "x-request": "PRIVATE_HEADER" }),
    body: new TextEncoder().encode(JSON.stringify({ error })),
  };
}

function reply(content: string, approved?: boolean | string): HttpResponseData {
  const fn = { name: "StructuredOutput", arguments: JSON.stringify({ approved }) };
  const delta =
    approved === undefined
      ? { content }
      : { tool_calls: [{ index: 0, id: content, function: fn }] };
  const frames = [
    { choices: [{ delta, finish_reason: approved === undefined ? "stop" : "tool_calls" }] },
    { choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } },
  ];
  return {
    status: 200,
    headers: new Headers({ "content-type": "text/event-stream" }),
    body: new TextEncoder().encode(
      frames.map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join(""),
    ),
  };
}

// Only the HTTP port is scripted. An actual data dependency is required:
// depends_on alone would merely order the nodes.
async function run(...responses: HttpResponseData[]) {
  const spec = validateSpec({
    meta: { name: "review" },
    schemas: { VERDICT: schema },
    nodes: [
      {
        id: "review",
        type: "agent",
        prompt: "PRIVATE_PROMPT",
        schema_ref: "VERDICT",
        tool_less: true,
        model: reviewer,
        retries: 1,
      },
      { id: "publish", type: "agent", prompt: "publish ${review}", model: "fixture/publisher" },
    ],
  });
  if ("issues" in spec) throw new Error(spec.message);
  const profile = getProviderProfile("openrouter");
  if (!profile) throw new Error("openrouter profile missing");
  const requests: Array<Record<string, unknown>> = [];
  const client = createChatCompletionsClient(
    "openrouter",
    { OPENROUTER_API_KEY: "PRIVATE_KEY" },
    {
      http: {
        post(request) {
          requests.push(JSON.parse(request.body) as Record<string, unknown>);
          const next = responses.shift();
          return next ? Promise.resolve(next) : Promise.reject(new Error("unexpected request"));
        },
      },
    },
  );
  const root = mkdtempSync(join(tmpdir(), "lohra-review-"));
  const db = openStateDatabase(join(root, "state.db"));
  try {
    const sessions = new SessionRepository(db.database, () => 1000, db.ftsEnabled);
    sessions.createSession({ id: "parent", source: "gateway" });
    const baseDispatch = vi.fn(() => Promise.resolve("unexpected dispatch"));
    const core = buildOrchestrationCore({
      sessions,
      parentSessionId: "parent",
      clientPool: new ClientPool(profile, client, { home: root, environment: {} }),
      baseDispatch,
      defaultModel: "fixture/default",
      cwd: root,
      parentToolDefinitions: [],
      fanout: { maxParallel: 1, maxSubsessions: 4, parentMaxIterations: 6, warnings: [] },
    });
    const runtime = new OrchestrationChildRuntime(core);
    const result = await new WorkflowEngine({ runtime }).run(spec);
    expect(requests[0]).toMatchObject({
      model: reviewer,
      tool_choice: choice,
      tools: [{ type: "function", function: { name: "StructuredOutput", parameters: schema } }],
    });
    expect(baseDispatch).not.toHaveBeenCalled();
    expect(responses).toHaveLength(0);
    return { requests, result };
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
    await client.close();
  }
}

const blocked = {
  status: "failed",
  outputs: { review: null, publish: null },
  leafRespawns: 0,
  forcingFallbacks: 0,
};

describe("structured review through OpenRouter (#1081)", () => {
  it.each([
    ["tool_choice is not supported by this model", "tool_choice_unsupported"],
    ["invalid input", "unknown"],
  ] as const)("blocks the dependent without a fallback on HTTP 400: %s", async (message, kind) => {
    const { requests, result } = await run(refusal(message));
    expect(requests).toHaveLength(1);
    expect(result).toMatchObject({ ...blocked, validationRetries: 0, faultKinds: [kind] });
    expect(result.faults).toEqual([
      expect.stringContaining("review: leaf failed (" + kind + "): HTTP 400"),
      "publish: upstream null",
    ]);
    expect(JSON.stringify(result.faults)).not.toMatch(/PRIVATE|metadata|headers|raw/iu);
    if (kind === "tool_choice_unsupported") {
      expect(result.faults[0]).toContain("check tool_choice support on this route");
    } else {
      expect(result.faults[0]).not.toContain("tool_choice");
    }
  });

  it("rejects invalid structured output even when the follow-up prose claims approval", async () => {
    const queue = [1, 2, 3].flatMap((i) => [
      reply("call_" + String(i), "yes"),
      reply('{"approved":true}'),
    ]);
    const { requests, result } = await run(...queue);
    expect(result).toMatchObject({ ...blocked, validationRetries: 2 });
    expect(result.faults).toContain("publish: upstream null");
    expect(requests.map((r) => r.model)).toEqual(Array(6).fill(reviewer));
    expect(requests.map((r) => r.tool_choice)).toEqual([
      choice,
      undefined,
      choice,
      undefined,
      choice,
      undefined,
    ]);
  });

  it("releases the dependent only after a schema-valid response", async () => {
    const { requests, result } = await run(
      reply("call_1", true),
      reply("done"),
      reply("published"),
    );
    expect(requests.map((r) => r.model)).toEqual([reviewer, reviewer, "fixture/publisher"]);
    expect(JSON.stringify(requests[2]?.messages)).toContain("approved");
    expect(result).toMatchObject({
      status: "complete",
      outputs: { review: { approved: true }, publish: "published" },
      validationRetries: 0,
      forcingFallbacks: 0,
      faults: [],
    });
  });
});
