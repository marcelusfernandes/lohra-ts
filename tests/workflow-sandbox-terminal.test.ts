import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { ClientPool } from "../src/agent/client-pool.js";
import { buildOrchestrationCore } from "../src/orchestration/chat-wiring.js";
import { getProviderProfile } from "../src/providers/index.js";
import {
  LockRepository,
  openStateDatabase,
  SessionRepository,
  WorkflowRepository,
} from "../src/state/index.js";
import { BUILTIN_DEFINITIONS } from "../src/tools/builtin-definitions.js";
import type { ToolDefinition } from "../src/tools/types.js";
import {
  ChatCompletionsClient,
  ChatCompletionsTransport,
  type HttpResponseData,
} from "../src/transports/index.js";
import { OrchestrationChildRuntime } from "../src/workflow/orchestration-runtime.js";
import { WorkflowService } from "../src/workflow/service.js";

interface Request {
  tools: ToolDefinition[];
  messages: { role: string; content: string }[];
}

// Ask for terminal even if it was not advertised. No real command runs.
function reply(call: boolean): HttpResponseData {
  const tool = {
    index: 0,
    id: "call-1",
    function: { name: "terminal", arguments: JSON.stringify({ command: "echo sentinel" }) },
  };
  const frames = [
    ...(call ? [{ choices: [{ delta: { tool_calls: [tool] }, finish_reason: null }] }] : []),
    {
      choices: [
        {
          delta: call ? {} : { content: "result: done" },
          finish_reason: call ? "tool_calls" : "stop",
        },
      ],
    },
    { choices: [], usage: { prompt_tokens: 9, completion_tokens: 3 } },
  ];
  return {
    status: 200,
    headers: new Headers({ "content-type": "text/event-stream" }),
    body: new TextEncoder().encode(
      frames.map((f) => "data: " + JSON.stringify(f) + "\n\n").join(""),
    ),
  };
}

it("keeps the real workflow sandbox, frozen prompt and provider catalog aligned without affecting ordinary children", async () => {
  const profile = getProviderProfile("openai");
  if (profile === null) throw new Error("openai profile missing");
  const requests: Request[] = [];
  const calls: string[] = [];
  const client = new ChatCompletionsClient({
    baseUrl: "http://fixture.invalid/v1",
    apiKey: "fixture",
    transport: new ChatCompletionsTransport(),
    http: {
      post(request) {
        requests.push(JSON.parse(request.body) as Request);
        if (requests.length > 4) return Promise.reject(new Error("unexpected model call"));
        return Promise.resolve(reply(requests.length % 2 === 1));
      },
    },
  });
  const root = mkdtempSync(join(tmpdir(), "lohra-confined-"));
  const db = openStateDatabase(join(root, "state.db"));
  try {
    const sessions = new SessionRepository(db.database, () => 1000, db.ftsEnabled);
    sessions.createSession({ id: "parent", source: "gateway" });
    const core = buildOrchestrationCore({
      fanout: { maxParallel: 2, maxSubsessions: 4, parentMaxIterations: 4, warnings: [] },
      sessions,
      parentSessionId: "parent",
      clientPool: new ClientPool(profile, client, { home: root, environment: {} }),
      baseDispatch: (name) => {
        calls.push(name);
        return Promise.resolve("executed");
      },
      parentToolDefinitions: BUILTIN_DEFINITIONS.filter((d) =>
        ["read_file", "write_file", "terminal", "delegate_task"].includes(d.function.name),
      ),
      defaultModel: "fixture-model",
      cwd: root,
    });
    const service = new WorkflowService({
      runtime: new OrchestrationChildRuntime(core),
      homeRoot: root,
      store: {
        repository: new WorkflowRepository(db.database),
        locks: new LockRepository(db.database),
        database: db.database,
        holder: "test",
        ttl: 900,
        ownershipOf: () => ({ fence: 0, holder: "test", now: 1000 }),
      },
    });
    const result = await service.runAndWait({
      meta: { name: "confined" },
      nodes: [{ id: "a", type: "agent", prompt: "test" }],
    });
    expect(result).toMatchObject({ sandbox_refusals: 1 });
    expect(calls).toEqual([]);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.messages.find((m) => m.role === "tool")?.content).toContain(
      "terminal cannot be confined",
    );
    for (const request of requests) {
      expect(request.tools.map((t) => t.function.name)).toEqual(["read_file", "write_file"]);
      expect(JSON.stringify(request.tools)).not.toContain("terminal");
      const system = request.messages.find((m) => m.role === "system")?.content;
      expect(system).toContain("Tools available to you: read_file, write_file —");
      expect(system).not.toContain("Tools available to you: read_file, write_file, terminal");
    }

    const { subId } = core.spawn({ prompt: "control" });
    expect(await core.collect(subId, true)).toMatchObject({
      kind: "settled",
      result: { status: "complete" },
    });
    expect(calls).toEqual(["terminal"]);
    expect(requests).toHaveLength(4);
    for (const request of requests.slice(2)) {
      expect(request.tools.map((t) => t.function.name)).toEqual([
        "read_file",
        "write_file",
        "terminal",
      ]);
      expect(request.messages.find((m) => m.role === "system")?.content).toContain(
        "Tools available to you: read_file, write_file, terminal —",
      );
      expect(JSON.stringify(request.tools)).toContain("prefer 'terminal'");
    }
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
