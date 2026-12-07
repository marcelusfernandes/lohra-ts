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
import { validateSpec, WorkflowEngine } from "../src/workflow/index.js";
import { OrchestrationChildRuntime } from "../src/workflow/orchestration-runtime.js";

interface Request {
  tools?: { function: { name: string } }[];
  tool_choice?: { function: { name: string } };
  messages: { content: string; tool_call_id?: string }[];
}

function reply(id?: string, answer?: number | string, text = "done"): HttpResponseData {
  const fn =
    answer === undefined
      ? { name: "read_file", arguments: '{"path":"permitted.txt"}' }
      : { name: "StructuredOutput", arguments: JSON.stringify({ answer }) };
  const delta = id ? { tool_calls: [{ index: 0, id, function: fn }] } : { content: text };
  const frames = [
    { choices: [{ delta, finish_reason: id ? "tool_calls" : "stop" }] },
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

// A call the sandbox and the child allowlist would both permit lets us
// distinguish tool_less denial from an accidental, unrelated sandbox refusal.
async function run(fields: Record<string, unknown>, responses: HttpResponseData[]) {
  const spec = validateSpec({
    meta: { name: "tool-less" },
    nodes: [
      { id: "review", ...(fields.type ? {} : { type: "agent", prompt: "Review" }), ...fields },
    ],
  });
  if ("issues" in spec) throw new Error(spec.message);
  const profile = getProviderProfile("openai");
  if (profile === null) throw new Error("openai profile missing");
  const requests: Request[] = [];
  const client = new ChatCompletionsClient({
    baseUrl: "http://fixture.invalid/v1",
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
  const root = mkdtempSync(join(tmpdir(), "lohra-workflow-tools-"));
  const db = openStateDatabase(join(root, "state.db"));
  try {
    const sessions = new SessionRepository(db.database, () => 1000, db.ftsEnabled);
    sessions.createSession({ id: "parent", source: "gateway" });
    const base = vi.fn(() => Promise.resolve("ok"));
    const sandbox = vi.fn();
    const core = buildOrchestrationCore({
      sessions,
      parentSessionId: "parent",
      clientPool: new ClientPool(profile, client, { home: root, environment: {} }),
      baseDispatch: base,
      defaultModel: "fixture-model",
      cwd: root,
      parentToolDefinitions: [
        { type: "function", function: { name: "read_file", description: "", parameters: {} } },
      ],
      fanout: { maxParallel: 1, maxSubsessions: 3, parentMaxIterations: 6, warnings: [] },
    });
    const runtime = new OrchestrationChildRuntime(core);
    const runId = "run";
    const handle = runtime.installLeafSandbox({
      runId,
      fence: 1,
      wrap: (dispatch) => (name, args) => {
        sandbox(name, args);
        return dispatch(name, args);
      },
    });
    try {
      const result = await new WorkflowEngine({ runtime, runId }).run(spec);
      expect(result.status).toBe("complete");
      expect(responses).toHaveLength(0);
      return { result, requests, base, sandbox };
    } finally {
      handle.dispose();
    }
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

describe("workflow tool_less (#1076)", () => {
  it("offers no tools without a schema and blocks a forged call before dispatch", async () => {
    const { result, requests, base, sandbox } = await run({ tool_less: true }, [
      reply("forged"),
      reply(),
    ]);
    expect(result.outputs.review).toBe("done");
    expect(base).not.toHaveBeenCalled();
    expect(sandbox).not.toHaveBeenCalled();
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.tools).toBeUndefined();
      expect(request.tool_choice).toBeUndefined();
      expect(request.messages[0]?.content).toContain("No operational tools");
    }
    expect(requests[1]?.messages.at(-1)?.content).toContain("tool_less");
  });

  it("preserves only StructuredOutput through schema correction and later iterations", async () => {
    const { result, requests, base, sandbox } = await run(
      {
        tool_less: true,
        schema: {
          type: "object",
          properties: { answer: { type: "integer" } },
          required: ["answer"],
        },
      },
      [reply("invalid", "wrong"), reply(), reply("forged"), reply("fixed", 42), reply()],
    );
    expect(result.validationRetries).toBe(1);
    expect(result.outputs.review).toEqual({ answer: 42 });
    expect(result.forcingFallbacks).toBe(0);
    expect(base).not.toHaveBeenCalled();
    expect(sandbox).not.toHaveBeenCalled();
    expect(requests.map((r) => r.tool_choice?.function.name)).toEqual([
      "StructuredOutput",
      undefined,
      "StructuredOutput",
      undefined,
      undefined,
    ]);
    for (const request of requests) {
      expect(request.tools?.map((t) => t.function.name)).toEqual(["StructuredOutput"]);
    }
    expect(requests[3]?.messages.at(-1)?.content).toContain("tool_less");
  });

  it("keeps the restriction on a fresh spawn after an empty output", async () => {
    const { requests, base, result } = await run({ tool_less: true, retries: 1 }, [
      reply(undefined, undefined, "  "),
      reply("forged"),
      reply(),
    ]);
    expect(result.leafRespawns).toBe(1);
    expect(result.outputs.review).toBe("done");
    expect(requests.every((r) => r.tools === undefined)).toBe(true);
    expect(base).not.toHaveBeenCalled();
  });

  it("applies a parallel branch policy without granting tools through a new spawn", async () => {
    const { requests, base, result } = await run(
      { type: "parallel", branches: [{ prompt: "read", tool_less: true }] },
      [reply("forged"), reply()],
    );
    expect(result.outputs.review).toEqual(["done"]);
    expect(requests[0]?.tools).toBeUndefined();
    expect(base).not.toHaveBeenCalled();
  });

  it("restricts the synthesis alone in a panel", async () => {
    const { requests, base, result } = await run(
      {
        type: "judge_panel",
        attempts: ["draft"],
        judges: 1,
        synthesize: { prompt: "review", tool_less: true },
      },
      [reply(), reply(undefined, undefined, '{"score":9}'), reply("forged"), reply()],
    );
    expect(result.outputs.review).toBe("done");
    expect(requests.map((r) => r.tools?.map((t) => t.function.name))).toEqual([
      ["read_file"],
      ["read_file"],
      undefined,
      undefined,
    ]);
    expect(base).not.toHaveBeenCalled();
  });

  it("preserves the stage retry budget while forcing its output on each spawn", async () => {
    const { requests, base, result } = await run(
      {
        type: "pipeline",
        items: ["one"],
        stages: [
          {
            prompt: "review",
            tool_less: true,
            retries: 1,
            schema: {
              type: "object",
              properties: { answer: { type: "integer" } },
              required: ["answer"],
            },
          },
        ],
      },
      [reply("bad", "wrong"), reply(), reply("fixed", 42), reply()],
    );
    expect(result.leafRespawns).toBe(1);
    expect(result.validationRetries).toBe(1);
    expect(result.outputs.review).toEqual([{ answer: 42 }]);
    expect(requests.map((r) => r.tool_choice?.function.name)).toEqual([
      "StructuredOutput",
      undefined,
      "StructuredOutput",
      undefined,
    ]);
    expect(base).not.toHaveBeenCalled();
  });
  it.each([{}, { tool_less: false }])(
    "keeps catalog and sandbox for ordinary nodes %j",
    async (fields) => {
      const { requests, base, sandbox } = await run(fields, [reply("allowed"), reply()]);
      expect(requests[0]?.tools?.map((t) => t.function.name)).toEqual(["read_file"]);
      expect(sandbox).toHaveBeenCalledExactlyOnceWith("read_file", { path: "permitted.txt" });
      expect(base).toHaveBeenCalledOnce();
    },
  );
});
