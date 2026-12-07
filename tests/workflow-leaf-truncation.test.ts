import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ClientPool } from "../src/agent/client-pool.js";
import { createChildRunner } from "../src/orchestration/child-runner.js";
import { OrchestrationCore } from "../src/orchestration/core.js";
import { getProviderProfile } from "../src/providers/index.js";
import {
  AuditRepository,
  LockRepository,
  openStateDatabase,
  SessionRepository,
  WorkflowRepository,
} from "../src/state/index.js";
import {
  ChatCompletionsClient,
  ChatCompletionsTransport,
  type HttpResponseData,
} from "../src/transports/index.js";
import { AuditTrail } from "../src/workflow/audit-trail.js";
import { OrchestrationChildRuntime } from "../src/workflow/orchestration-runtime.js";
import { WorkflowService } from "../src/workflow/service.js";

const partial = "private unfinished answer";
const agent = { type: "agent", prompt: "draft", retries: 0 };
const parallel = { type: "parallel", branches: ["draft"], retries: 1 };

function stream(
  content: string,
  finish: "stop" | "length",
  input = 11,
  output = 4,
): HttpResponseData {
  const frames = [
    { choices: [{ delta: { content }, finish_reason: finish }] },
    { choices: [], usage: { prompt_tokens: input, completion_tokens: output } },
  ];
  return {
    status: 200,
    headers: new Headers({ "content-type": "text/event-stream" }),
    body: new TextEncoder().encode(
      frames.map((f) => "data: " + JSON.stringify(f) + "\n\n").join(""),
    ),
  };
}

// Only HTTP is scripted. Exercise provider decoding, child settlement, engine,
// fenced SQLite cache, audit and the run ledger together (#1042 / #1077).
async function run(
  first: typeof agent | typeof parallel,
  queue: HttpResponseData[],
  tokenBudget = 10_000,
) {
  const profile = getProviderProfile("openai");
  if (profile === null) throw new Error("openai fixture profile missing");
  const requests: string[] = [];
  const client = new ChatCompletionsClient({
    baseUrl: "http://fixture.invalid/v1",
    apiKey: "fixture",
    transport: new ChatCompletionsTransport(),
    http: {
      post(request) {
        requests.push(request.body);
        const response = queue.shift();
        return response
          ? Promise.resolve(response)
          : Promise.reject(new Error("unexpected request"));
      },
    },
  });
  const root = mkdtempSync(join(tmpdir(), "lohra-leaf-truncation-"));
  const db = openStateDatabase(join(root, "state.db"));
  try {
    const sessions = new SessionRepository(db.database, () => 1000, db.ftsEnabled);
    sessions.createSession({ id: "parent", source: "gateway" });
    let seq = 0;
    const runChild = createChildRunner({
      sessions,
      parentSessionId: "parent",
      clientPool: new ClientPool(profile, client, { home: root, environment: {} }),
      baseDispatch: () => Promise.reject(new Error("unexpected tool call")),
      parentToolDefinitions: [],
      defaultModel: "fixture-model",
      cwd: root,
      idSource: () => "msg-" + String(++seq),
      clock: () => 1000,
      childMaxIterations: 3,
    });
    const core = new OrchestrationCore({
      runChild,
      idSource: () => "leaf-" + String(++seq),
      maxSubsessions: 8,
      maxParallel: 4,
      buildSubagentPrompt: () => "SYS",
    });
    const repository = new WorkflowRepository(db.database);
    const audit = new AuditRepository(db.database);
    const service = new WorkflowService({
      runtime: new OrchestrationChildRuntime(core),
      auditTrail: new AuditTrail(audit),
      store: {
        repository,
        locks: new LockRepository(db.database),
        database: db.database,
        holder: "test",
        ttl: 900,
        ownershipOf: () => ({ fence: 0, holder: "test", now: 1000 }),
      },
    });
    try {
      // A data dependency requires a valid result. depends_on alone only orders nodes.
      const spec = {
        meta: { name: "truncation" },
        nodes: [
          { id: "draft", ...first },
          { id: "review", type: "agent", prompt: "check ${draft}" },
        ],
      };
      const started = service.start(spec, {}, { tokenBudget });
      if ("error" in started) throw new Error(started.error);
      const runId = started.run_id;
      const final = await service.status(runId, true);
      const { events } = audit.query({ runId, limit: 50 });
      const terminals = events.filter((e) =>
        ["leaf.completed", "leaf.failed"].includes(e.event_type),
      );
      const cells = db.database
        .prepare(
          "SELECT node_id, output_json FROM workflow_node_cache WHERE run_id = ? ORDER BY node_id",
        )
        .all(runId);
      const row = repository.getRunSpend(runId);
      const spend = { tokens_in: Number(row?.tokens_in), tokens_out: Number(row?.tokens_out) };
      expect(JSON.stringify({ final, events, cells, requests })).not.toContain(partial);
      return { final, terminals, cells, spend, requests };
    } finally {
      await service.shutdown();
    }
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const failed = {
  event_type: "leaf.failed",
  identity: { node_path: ["draft"], attempt: 0 },
  data: {
    status: "failed",
    error_kind: "output_truncated",
    usage: { tokens_in: 11, tokens_out: 4 },
  },
};

describe("durable workflow leaf truncation (#1077)", () => {
  it.each([partial, ""])(
    "rejects length before caching or dispatching a dependent %#",
    async (text) => {
      const { final, terminals, cells, spend, requests } = await run(agent, [
        stream(text, "length"),
      ]);
      expect(requests).toHaveLength(1);
      expect(final).toMatchObject({
        status: "failed",
        outputs: { draft: null, review: null },
        leaf_respawns: 0,
      });
      expect(final).toHaveProperty(
        "faults",
        expect.arrayContaining([
          expect.stringContaining("output_truncated"),
          "review: upstream null",
        ]),
      );
      expect(terminals).toMatchObject([failed]);
      expect(cells).toEqual([]);
      expect(spend).toMatchObject({ tokens_in: 11, tokens_out: 4 });
    },
  );

  it("allows a complete response through the same cache and dependency", async () => {
    const { final, terminals, cells, spend, requests } = await run(agent, [
      stream("valid draft", "stop"),
      stream("approved", "stop", 5, 2),
    ]);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain("check valid draft");
    expect(final).toMatchObject({
      status: "complete",
      outputs: { draft: "valid draft", review: "approved" },
    });
    expect(terminals.map((event) => event.event_type)).toEqual([
      "leaf.completed",
      "leaf.completed",
    ]);
    expect(cells).toEqual([
      { node_id: "draft", output_json: JSON.stringify("valid draft") },
      { node_id: "review", output_json: JSON.stringify("approved") },
    ]);
    expect(spend).toMatchObject({ tokens_in: 16, tokens_out: 6 });
  });

  it("only caches and reviews the recovered branch, charging every attempt once", async () => {
    const { final, terminals, cells, spend, requests } = await run(parallel, [
      stream(partial, "length"),
      stream("recovered", "stop", 7, 3),
      stream("approved", "stop", 5, 2),
    ]);
    expect(requests).toHaveLength(3);
    expect(requests[2]).toContain("recovered");
    expect(final).toMatchObject({
      outputs: { draft: ["recovered"], review: "approved" },
      leaf_respawns: 1,
    });
    expect(terminals).toMatchObject([
      failed,
      { event_type: "leaf.completed", identity: { node_path: ["draft"], attempt: 1 } },
      { event_type: "leaf.completed", identity: { node_path: ["review"], attempt: 0 } },
    ]);
    expect(cells).toContainEqual({ node_id: "draft", output_json: JSON.stringify("recovered") });
    expect(spend).toMatchObject({ tokens_in: 23, tokens_out: 9 });
  });

  it("stops at the configured branch retry limit", async () => {
    const { final, terminals, cells, spend, requests } = await run(parallel, [
      stream(partial, "length"),
      stream("", "length", 7, 3),
    ]);
    expect(requests).toHaveLength(2);
    expect(final).toMatchObject({
      status: "failed",
      outputs: { draft: null, review: null },
      leaf_respawns: 1,
    });
    expect(terminals).toMatchObject([
      failed,
      {
        event_type: "leaf.failed",
        identity: { attempt: 1 },
        data: { error_kind: "output_truncated" },
      },
    ]);
    expect(cells).toEqual([]);
    expect(spend).toMatchObject({ tokens_in: 18, tokens_out: 7 });
  });

  it("charges length against the token budget before retrying", async () => {
    const { final, terminals, cells, spend, requests } = await run(
      parallel,
      [stream(partial, "length", 1996, 4)],
      2000,
    );
    expect(requests).toHaveLength(1);
    expect(final).toMatchObject({ status: "paused", pause_reason: "token_budget_exhausted" });
    expect(terminals).toMatchObject([
      { ...failed, data: { ...failed.data, usage: { tokens_in: 1996, tokens_out: 4 } } },
    ]);
    expect(cells).toEqual([]);
    expect(spend).toMatchObject({ tokens_in: 1996, tokens_out: 4 });
  });
});
