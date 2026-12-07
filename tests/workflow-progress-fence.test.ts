// Issue #125: progress_json is now persisted after EVERY completed node
// (service.ts's `persistLine`, hooked off the engine's "node" events), not
// only at the terminal write. This is a NEW small file rather than another
// addition to tests/workflow-service-durability.test.ts (already well over
// the 800-line `arquivo-grande` limit — growing it further would fail the
// `contratos` check; the issue's own text anticipated this: "arquivo novo
// pequeno").
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openStateDatabase } from "../src/state/index.js";
import type { StateWarning } from "../src/state/index.js";
import { productionOwnershipStore } from "../src/workflow/ownership-store.js";
import { WorkflowService } from "../src/workflow/service.js";
import type { ChildResult, ChildRuntime, LeafSandboxHandle } from "../src/workflow/runtime.js";

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
});

/** The minimal leaf sandbox a durable launch requires before any leaf can
 * spawn (service.ts refuses fail-closed without it) — no tool dispatch is
 * exercised by these two nodes, so there is nothing to wrap. */
function withMinimalLeafSandbox<T extends ChildRuntime>(runtime: T): T {
  return Object.assign(runtime, {
    installLeafSandbox: (): LeafSandboxHandle => ({ dispose: () => undefined }),
  });
}

describe("workflow service — progress persisted per node (issue #125)", () => {
  it("a node's own progress write is fenced: a stale acquisition never overwrites the line", async () => {
    const root = mkdtempSync(join(tmpdir(), "lohra-progress-fence-"));
    roots.push(root);
    const connection = openStateDatabase(join(root, "state.db"));
    try {
      // Issue #135: the sink is threaded through `productionOwnershipStore`
      // (not a bare `new WorkflowRepository(...)`, which defaults to a
      // no-op) — that's the actual composition chat.ts/dashboard.ts use.
      const warnings: StateWarning[] = [];
      let clock = 1000;
      const store = productionOwnershipStore(connection.database, {
        holder: "test",
        now: () => clock,
        warning: (warning) => warnings.push(warning),
      });
      let leafSeq = 0;
      const runtime: ChildRuntime = withMinimalLeafSandbox({
        spawn(): string {
          leafSeq += 1;
          // node "b"'s leaf spawns after node "a" already completed and its
          // OWN progress write landed under a live lease; push the clock
          // past the 900s TTL so "b"'s progress write (and the terminal
          // write after it) both present a stale token and are refused.
          if (leafSeq === 2) clock = 1000 + 901;
          return `leaf-${String(leafSeq)}`;
        },
        collect: (): ChildResult => ({
          status: "complete",
          output: { answer: "ok" },
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
          },
        }),
        steer: () => undefined,
        cancel: () => undefined,
      });
      const service = new WorkflowService({
        runtime,
        // no live timers: only the per-cell top-up could renew the lease,
        // and node "b"'s own top-up attempt is itself refused past the TTL
        timerFactory: () => ({ cancel: () => undefined }),
        store,
      });
      const started = service.start({
        meta: { name: "progress-fence" },
        nodes: [
          { id: "a", type: "agent", prompt: "one" },
          { id: "b", type: "agent", prompt: "two ${a.answer}" },
        ],
      });
      if ("error" in started) throw new Error(started.error);
      await service.status(started.run_id, true);
      const line = store.repository.getRunState(started.run_id) as Record<string, unknown>;
      // "a"'s progress write landed (done=1); "b"'s own progress write and
      // the terminal write were both refused — the line never advances past
      // what the last LIVE acquisition wrote, and status stays "running"
      // (never overwritten with a stale "complete").
      const progress = JSON.parse(String(line.progress_json)) as { total: number; done: number };
      expect(progress.total).toBe(2);
      expect(progress.done).toBe(1);
      expect(line.status).toBe("running");
      // Issue #135: the refusal is no longer silent — the sink registered
      // on the production store's repository sees every STALE_FENCE_WRITE
      // the stale acquisition triggers. Issue #143 hardened this from
      // `toBeGreaterThan(0)` to an exact count, traced by instrumenting the
      // sink with a stack trace once (reverted, not committed): FOUR owned
      // writes present node "b"'s stale token past the run's engine.ts —
      // its own cache cell+cost write (`SqliteWorkflowCache.put`, node "b"'s
      // agent result), its own intermediate progress write (the #125
      // per-node hook), the terminal write, and the spend write persisted
      // right after the terminal write (service.ts:1049). Reproduced
      // identically across 5 runs.
      expect(warnings).toHaveLength(4);
      for (const warning of warnings) {
        expect(warning.cause).toBe("STALE_FENCE_WRITE");
        expect(warning.runId).toBe(started.run_id);
      }
      connection.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("durable progress while running (#1112)", () => {
  const first = { id: "first", type: "agent", prompt: "one" };
  const second = { id: "second", type: "agent", prompt: "two ${first.answer}" };
  // Declare in reverse order so the initial plan has to reflect execution order.
  const spec = { meta: { name: "observe" }, nodes: [second, first] };

  function harness() {
    const root = mkdtempSync(join(tmpdir(), "lohra-progress-active-"));
    roots.push(root);
    const path = join(root, "state.db");
    const writer = openStateDatabase(path);
    const reader = openStateDatabase(path);
    const warnings: StateWarning[] = [];
    let clock = 1_000;
    const store = productionOwnershipStore(writer.database, {
      holder: "test",
      now: () => clock,
      warning: (warning) => warnings.push(warning),
    });
    const observed = productionOwnershipStore(reader.database).repository;
    const progress = (id: string): unknown =>
      JSON.parse(String(observed.getRunState(id)?.progress_json)) as unknown;
    const spend = (id: string) => {
      const row = observed.getRunSpend(id);
      return [Number(row?.tokens_in), Number(row?.tokens_out)];
    };
    const starts: unknown[] = [];
    const service = () =>
      new WorkflowService({
        store,
        timerFactory: () => ({ cancel: () => undefined }),
        runtime: withMinimalLeafSandbox({
          spawn(request) {
            starts.push(progress(request.causalContext.runId));
            return "leaf-" + String(starts.length);
          },
          collect: (): ChildResult => ({
            status: "complete",
            output: { answer: "ok" },
            usage: {
              inputTokens: 3,
              outputTokens: 2,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
            },
          }),
          steer: () => undefined,
          cancel: () => undefined,
        }),
      });
    return {
      service,
      starts,
      spend,
      progress,
      warnings,
      takeOver(id: string) {
        clock += store.ttl + 1;
        return store.locks.acquireRunLease(id, store.holder, clock, store.ttl);
      },
      close() {
        reader.close();
        writer.close();
      },
    };
  }

  it("a second connection sees the plan at registration and both node starts before collection", async () => {
    const h = harness();
    try {
      const service = h.service();
      const started = service.start(spec);
      if ("error" in started) throw new Error(started.error);
      const plan = h.progress(started.run_id);
      expect(await service.status(started.run_id, true)).toMatchObject({ status: "complete" });
      expect(plan).toMatchObject({
        total: 2,
        done: 0,
        running: 0,
        pending: 2,
        nodes: [
          { id: "first", state: "pending" },
          { id: "second", state: "pending" },
        ],
      });
      expect(h.starts).toEqual([
        {
          total: 2,
          done: 0,
          running: 1,
          pending: 1,
          nodes: [
            { id: "first", state: "running" },
            { id: "second", state: "pending" },
          ],
        },
        {
          total: 2,
          done: 1,
          running: 1,
          pending: 0,
          nodes: [
            { id: "first", state: "complete" },
            { id: "second", state: "running" },
          ],
        },
      ]);
      expect(h.progress(started.run_id)).toMatchObject({
        total: 2,
        done: 2,
        running: 0,
        pending: 0,
      });
      expect(h.spend(started.run_id)).toEqual([6, 4]);
    } finally {
      h.close();
    }
  });

  it("a new fence for the same holder blocks stale node starts as well as completions", async () => {
    const h = harness();
    try {
      const service = h.service();
      const started = service.start(spec);
      if ("error" in started) throw new Error(started.error);
      const plan = h.progress(started.run_id);
      expect(h.takeOver(started.run_id)).toBe(2);
      expect(await service.status(started.run_id, true)).toMatchObject({
        cause: "STALE_FENCE_WRITE",
      });
      expect(h.warnings[0]).toMatchObject({ cause: "STALE_FENCE_WRITE", runId: started.run_id });
      expect(h.progress(started.run_id)).toEqual(plan);
      expect(h.starts).toEqual([plan, plan]);
    } finally {
      h.close();
    }
  });

  it("a cold resume replays the cached first node without duplicating its spend", async () => {
    const h = harness();
    try {
      const service = h.service();
      const started = service.start({
        meta: spec.meta,
        nodes: [first, { id: "review", type: "checkpoint", prompt: "ok?", default: "yes" }, second],
      });
      if ("error" in started) throw new Error(started.error);
      const id = started.run_id;
      expect(await service.status(id, true)).toMatchObject({ status: "paused" });
      expect(h.spend(id)).toEqual([3, 2]);
      expect(h.starts).toHaveLength(1);
      expect(await h.service().runAndWait(null, {}, { resumeRunId: id })).toMatchObject({
        status: "complete",
      });
      expect(h.starts).toHaveLength(2);
      expect(h.starts[1]).toMatchObject({ done: 2, running: 1, total: 3 });
      expect(h.progress(id)).toMatchObject({ done: 3, running: 0, total: 3 });
      expect(h.spend(id)).toEqual([6, 4]);
    } finally {
      h.close();
    }
  });
});
