import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  LockRepository,
  openStateDatabase,
  WorkflowRepository,
  type RunStateFields,
} from "../src/state/index.js";
import { productionOwnershipStore } from "../src/workflow/ownership-store.js";
import { WorkflowService } from "../src/workflow/service.js";
import { templateHash } from "../src/workflow/template-run.js";

const paths: string[] = [];
const connections: ReturnType<typeof openStateDatabase>[] = [];
afterEach(() => {
  for (const connection of connections.splice(0)) connection.close();
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});
const meta = {
  name: "measure",
  origin: { by: "agent", run_id: "author" },
  contracts: { output: { node: "answer", schema: { type: "string" } } },
};
const hash = "a".repeat(64);
const another = "b".repeat(64);
const validated = JSON.stringify({ delivery_status: "validated" });
function fixture(existing?: string) {
  const path = existing ?? mkdtempSync(join(tmpdir(), "lohra-template-uses-"));
  if (!existing) paths.push(path);
  const connection = openStateDatabase(join(path, "state.db"));
  connections.push(connection);
  const { database } = connection;
  const repo = new WorkflowRepository(database);
  const locks = new LockRepository(database);
  const leases = new Map<string, number>();
  function own(run: string) {
    const previous = leases.get(run);
    if (previous !== undefined) return previous;
    const token = locks.acquireRunLease(run, "host", 10, 20);
    if (token === null) throw new Error("lease not acquired");
    leases.set(run, token);
    return token;
  }
  const state = (ref = "report", revision = hash) => repo.templateLifecycle(ref, revision, meta);
  function write(run: string, status = "complete", overrides: Partial<RunStateFields> = {}) {
    const fields: RunStateFields = {
      status,
      name: "measure",
      owner: "host",
      holder: "host",
      now: 10,
      updatedAt: 10,
      fence: own(run),
      pauseReason: null,
      pausePayloadJson: validated,
      templateRef: "report",
      templateHash: hash,
      specJson: JSON.stringify({ meta }),
      argsJson: '{"csv":"PRIVATE"}',
      tokenBudget: null,
      tainted: false,
      progressJson: null,
      auditSegmentId: null,
      ...overrides,
    };
    return repo.putRunState(run, fields);
  }
  return { path, repo, database, state, write };
}
describe("durable template evidence (#1114)", () => {
  it("begins in trial, promotes, demotes and recovers in arrival order even when timestamps tie", () => {
    const { state, write } = fixture();
    expect(state()).toEqual({
      state: "trial",
      reason: "insufficient_evidence",
      successes: 0,
      failures: 0,
    });
    expect(write("z")).toBe(true);
    expect(state()).toMatchObject({ state: "trial", successes: 1 });
    write("y");
    expect(state()).toEqual({
      state: "active",
      reason: "validated_streak",
      successes: 2,
      failures: 0,
    });
    write("x", "degraded");
    expect(state()).toMatchObject({ state: "active", successes: 0, failures: 1 });
    write("w", "failed");
    expect(state()).toEqual({
      state: "demoted",
      reason: "failed_streak",
      successes: 0,
      failures: 2,
    });
    write("v");
    expect(state()).toMatchObject({ state: "demoted", successes: 1, failures: 0 });
    write("u");
    write("t");
    expect(state()).toMatchObject({ state: "active", successes: 2 });
  });
  it("separates ref, exact hash and profile, excludes the author, inline specs and legacy rows", () => {
    const { state, write, database, path } = fixture();
    write("author");
    write("inline", "complete", { templateRef: null, templateHash: null });
    write("old", "complete", { templateHash: null });
    database
      .prepare(
        "INSERT INTO workflow_run_state(run_id,updated_at,template_ref,template_hash,status,pause_payload_json) VALUES ('legacy',0,'report',?,'complete',?)",
      )
      .run(hash, validated);
    write("other-ref", "complete", { templateRef: "else" });
    write("other-revision", "complete", { templateHash: another });
    write("one");
    expect(state()).toMatchObject({ state: "trial", successes: 1 });
    expect(state("else")).toMatchObject({ state: "trial", successes: 1 });
    expect(state("report", another)).toMatchObject({ state: "trial", successes: 1 });
    write("two");
    expect(fixture(path).state().state).toBe("active");
    expect(fixture().state().state).toBe("trial");
    expect(
      database
        .prepare("SELECT * FROM workflow_template_uses")
        .columns()
        .map((c) => c.name),
    ).toEqual(["seq", "run_id", "template_ref", "template_hash", "outcome", "transition"]);
  });
  it("requires a verified output gate and rejects complete without verification as a streak", () => {
    const { state, write, repo } = fixture();
    write("good");
    write("unknown", "complete", { pausePayloadJson: null });
    write("next");
    expect(state()).toMatchObject({ state: "trial", successes: 1 });
    write("invalid", "complete", { pausePayloadJson: "{" });
    expect(state()).toMatchObject({ state: "trial", successes: 0 });
    const noGate = { name: "sample", contracts: { input_schema: { type: "object" } } };
    for (const id of ["a", "b"])
      write(id, "complete", { templateHash: another, specJson: JSON.stringify({ meta: noGate }) });
    expect(repo.templateLifecycle("report", another, noGate)).toEqual({
      state: "trial",
      reason: "no_gate",
      successes: 0,
      failures: 0,
    });
    expect(state("report", another).state).toBe("trial");
  });
  it("counts each run only once, including when an escalation resumes with verified output", () => {
    const { state, write } = fixture();
    write("a");
    write("a");
    write("a");
    expect(state().state).toBe("trial");
    write("ask", "paused", { pauseReason: "escalated" });
    write("ask");
    write("b");
    expect(state()).toMatchObject({ state: "trial", successes: 1 });
    write("wait", "paused", { pauseReason: "checkpoint" });
    write("cancel", "cancelled");
    write("pending", "running");
    expect(state()).toMatchObject({ state: "trial", successes: 1, failures: 0 });
    write("wait");
    expect(state().state).toBe("active");
  });
  it("keeps a run's worst outcome at its original position and repairs both affected pairs", () => {
    const { state, write } = fixture();
    write("a");
    write("b");
    write("c");
    expect(state().state).toBe("active");
    write("b", "failed");
    write("b");
    expect(state()).toMatchObject({ state: "trial", successes: 1 });
    write("a", "degraded");
    expect(state()).toMatchObject({ state: "demoted", successes: 1 });
    write("z");
    expect(state().state).toBe("active");
  });
  it("finds the last decisive pair across an arbitrarily long alternating tail", () => {
    const { state, write, database } = fixture();
    database.transaction(() => {
      write("1");
      write("2");
      for (let i = 0; i < 130; i++) write("alt-" + String(i), i % 2 === 0 ? "failed" : "complete");
    })();
    expect(state()).toMatchObject({ state: "active", successes: 1 });
    expect(Object.isFrozen(state())).toBe(true);
  });
  it("uses indexed and capped lookups, including with no previous transition", () => {
    const { state, database } = fixture();
    const prepare = vi.spyOn(database, "prepare");
    state();
    const queries = prepare.mock.calls
      .map(([sql]) => sql)
      .filter((sql) => sql.includes("workflow_template_uses"));
    prepare.mockRestore();
    expect(queries).toHaveLength(2);
    for (const query of queries) {
      expect(query).toMatch(/LIMIT [12]$/i);
      const plan = database.prepare("EXPLAIN QUERY PLAN " + query).all("report", hash) as {
        detail: string;
      }[];
      expect(plan.map((step) => step.detail)).toEqual([
        expect.stringMatching(
          /SEARCH workflow_template_uses USING INDEX idx_wtu_(decision|revision)/,
        ),
      ]);
    }
  });

  it("preserves active through unverified runs and honors artifact-only verification and degraded history", () => {
    const { repo, write } = fixture();
    const artifacts = { contracts: { artifacts: [{ node: "answer", path: "summary.csv" }] } };
    const specJson = JSON.stringify({ meta: artifacts });
    const current = () => repo.templateLifecycle("report", hash, artifacts);
    write("a", "complete", { specJson });
    write("b", "complete", { specJson });
    write("c", "complete", { specJson, pausePayloadJson: "{}" });
    expect(current()).toMatchObject({ state: "active", successes: 0, failures: 0 });
    expect(repo.templateLifecycle("report", hash, {})).toMatchObject({
      state: "trial",
      reason: "no_gate",
    });
    write("d", "complete", {
      specJson,
      pausePayloadJson: JSON.stringify({ delivery_status: "failed" }),
    });
    write("e", "complete", {
      specJson,
      pausePayloadJson: JSON.stringify({ delivery_status: "validated", prior_degraded: true }),
    });
    expect(current()).toMatchObject({ state: "demoted", failures: 2 });
  });

  it("cannot promote after failures on a revision without an output gate", () => {
    const { repo, write } = fixture();
    const specJson = JSON.stringify({ meta: {} });
    write("a", "failed", { specJson });
    write("b", "failed", { specJson });
    write("c", "complete", { specJson });
    write("d", "complete", { specJson });
    expect(repo.templateLifecycle("report", hash, {})).toMatchObject({
      state: "demoted",
      reason: "no_gate",
      successes: 0,
    });
  });
  it("rejects wrong owner, stale fence, expired lease and rolls both writes back on an evidence error", () => {
    const { repo, state, write, database } = fixture();
    expect(write("wrong", "complete", { holder: "other" })).toBe(false);
    expect(write("expired", "complete", { now: 30 })).toBe(false);
    expect(write("stale", "complete", { fence: 0 })).toBe(false);
    expect(state().successes).toBe(0);
    database.exec(
      "CREATE TRIGGER fail_use BEFORE INSERT ON workflow_template_uses BEGIN SELECT RAISE(ABORT,'no use'); END",
    );
    expect(() => write("abort")).toThrow("no use");
    expect(repo.getRunState("abort")).toBeNull();
    expect(state().successes).toBe(0);
  });
  it.each([false, true])(
    "counts only host-fired escalations, even with launch answers (nested=%s)",
    async (nested) => {
      const { repo, database, path } = fixture();
      const review = {
        id: "review",
        type: "escalate",
        when: { field_true: { path: "${args.flag}" } },
        kind: "review",
        summary: "Check",
      };
      const inner = { meta: { name: "inner" }, nodes: [review] };
      const raw = {
        meta: {
          name: "host",
          contracts: {
            output: {
              node: "answer",
              schema: {
                type: "object",
                required: ["escalated"],
                properties: { escalated: { type: "boolean" } },
              },
            },
          },
        },
        nodes: [
          nested
            ? { id: "sub", type: "workflow", ref: "inner", args: { flag: "${args.flag}" } }
            : review,
          {
            id: "answer",
            type: "agent",
            prompt: "report",
            schema: { type: "object", properties: { escalated: { type: "boolean" } } },
            depends_on: [nested ? "sub" : "review"],
          },
        ],
      };
      const service = new WorkflowService({
        runtime: {
          spawn: () => "id",
          collect: () => ({ status: "complete", output: '{"escalated":true}' }),
          steer: () => undefined,
          cancel: () => undefined,
          installLeafSandbox: () => ({ dispose: () => undefined }),
        },
        store: productionOwnershipStore(database, {
          holder: "test",
          now: () => 10,
          warning: () => undefined,
        }),
        loader: (ref) => (ref === "inner" ? inner : raw),
        timerFactory: () => ({ cancel: () => undefined }),
      });
      const revision = templateHash(raw);
      for (const [i, flag] of [true, true, false, false].entries()) {
        const launch = service.start(
          undefined,
          { flag },
          { template: "report", checkpointAnswers: { [nested ? "sub.review" : "review"]: "yes" } },
        );
        if ("error" in launch) throw new Error(launch.error);
        const result = await service.status(launch.run_id, true);
        const expected = { review: { escalated: flag } };
        expect(result).toMatchObject({
          status: "complete",
          delivery_status: "validated",
          outputs: { answer: { escalated: true }, ...(nested ? { sub: expected } : expected) },
        });
        if (i === 1) {
          expect(repo.templateLifecycle("report", revision, raw.meta)).toMatchObject({
            state: "trial",
            successes: 0,
            failures: 0,
          });
          expect(fixture(path).repo.templateLifecycle("report", revision, raw.meta).successes).toBe(
            0,
          );
        }
      }
      expect(repo.templateLifecycle("report", revision, raw.meta)).toMatchObject({
        state: "active",
        successes: 2,
      });
    },
  );

  it("retains an answered escalation across a later pause and resume, but still records failures", () => {
    const { write, state, path } = fixture();
    const intervention = {
      pausePayloadJson: JSON.stringify({
        escalation_triggered: true,
        delivery_status: "validated",
      }),
    };
    write("a");
    write("b", "paused", { ...intervention, pauseReason: "checkpoint" });
    write("b");
    expect(fixture(path).state()).toMatchObject({ state: "trial", successes: 0, failures: 0 });
    write("b", "failed", intervention);
    write("b");
    write("c", "degraded", intervention);
    expect(state()).toMatchObject({ state: "demoted", failures: 2 });
  });
  it("does not promote a missing CSV in a durable run even when a valid run precedes it", async () => {
    const { repo, database } = fixture();
    const raw = {
      meta: {
        name: "csv",
        contracts: {
          input_schema: {
            type: "object",
            required: ["csv"],
            properties: { csv: { type: "string", pattern: "^id,valor" } },
          },
          output: { node: "answer", schema: { type: "string" } },
        },
      },
      nodes: [{ id: "answer", type: "agent", prompt: "read ${args.csv}" }],
    };
    const service = new WorkflowService({
      runtime: {
        spawn: () => "id",
        collect: () => ({ status: "complete", output: "ok" }),
        steer: () => undefined,
        cancel: () => undefined,
        installLeafSandbox: () => ({ dispose: () => undefined }),
      },
      store: productionOwnershipStore(database, {
        holder: "test",
        now: () => 10,
        warning: () => undefined,
      }),
      loader: () => raw,
      timerFactory: () => ({ cancel: () => undefined }),
    });
    for (const csv of ["id,valor\n1,12", "ARQUIVO_AUSENTE", "id,valor\n2,15"]) {
      const launch = service.start(undefined, { csv }, { template: "report" });
      if ("error" in launch) throw new Error(launch.error);
      const result = await service.status(launch.run_id, true);
      expect(result).toMatchObject({ status: csv === "ARQUIVO_AUSENTE" ? "failed" : "complete" });
    }
    expect(repo.templateLifecycle("report", templateHash(raw), raw.meta)).toMatchObject({
      state: "trial",
      successes: 1,
    });
  });
});

it("requires verified calculations for promotion and counts a wrong sum as a failure (#1174)", async () => {
  const { repo, database } = fixture();
  const raw = {
    meta: {
      name: "payments",
      contracts: {
        checks: [{ op: "sum", input: "items", field: "total", by: "value", node: "sum" }],
      },
    },
    nodes: [{ id: "sum", type: "agent", prompt: "sum ${args.items}", schema: { type: "object" } }],
  };
  const service = new WorkflowService({
    runtime: {
      spawn: () => "id",
      collect: () => ({ status: "complete", output: '{"total":10}' }),
      steer: () => undefined,
      cancel: () => undefined,
      installLeafSandbox: () => ({ dispose: () => undefined }),
    },
    store: productionOwnershipStore(database, {
      holder: "test",
      now: () => 10,
      warning: () => undefined,
    }),
    loader: () => raw,
    timerFactory: () => ({ cancel: () => undefined }),
  });
  const state = () => repo.templateLifecycle("report", templateHash(raw), raw.meta);
  for (const value of [10, 11, 10, 10]) {
    const launch = service.start(undefined, { items: [{ value }] }, { template: "report" });
    if ("error" in launch) throw new Error(launch.error);
    const result = await service.status(launch.run_id, true);
    if (value === 11) {
      expect(result).toMatchObject({ status: "failed", delivery_status: "failed" });
      expect(state()).toMatchObject({ state: "trial", failures: 1, successes: 0 });
    } else {
      expect(result).toMatchObject({ status: "complete", delivery_status: "validated" });
    }
  }
  expect(state()).toMatchObject({ state: "active", successes: 2 });
});

it("keeps an unknown check key in the durable spec and rejects it again on resume (#1174)", async () => {
  const { path, database } = fixture();
  const rule = { op: "count", input: "items", node: "sum", field: "total", ["__proto__"]: "extra" };
  const raw = {
    meta: { name: "payments", contracts: { checks: [rule] } },
    nodes: [{ id: "sum", type: "agent", prompt: "count", schema: { type: "object" } }],
  };
  const spawn = vi.fn(() => "id");
  function service(db: typeof database) {
    return new WorkflowService({
      runtime: {
        spawn,
        collect: () => ({ status: "complete", output: '{"total":1}' }),
        steer: () => undefined,
        cancel: () => undefined,
        installLeafSandbox: () => ({ dispose: () => undefined }),
      },
      store: productionOwnershipStore(db, {
        holder: "test",
        now: () => 10,
        warning: () => undefined,
      }),
      loader: () => raw,
      timerFactory: () => ({ cancel: () => undefined }),
    });
  }
  const first = service(database);
  const launch = first.start(undefined, { items: [{}] }, { template: "report" });
  if ("error" in launch) throw new Error(launch.error);
  const failed = { status: "failed", delivery_status: "failed" };
  expect(await first.status(launch.run_id, true)).toMatchObject(failed);
  const reopened = fixture(path);
  const persisted = reopened.repo.getRunState(launch.run_id);
  expect(persisted?.spec_json).toContain(JSON.stringify(rule));
  const resumed = await service(reopened.database).runAndWait(
    null,
    {},
    { resumeRunId: launch.run_id },
  );
  expect(resumed).toMatchObject(failed);
  expect(spawn).not.toHaveBeenCalled();
});
