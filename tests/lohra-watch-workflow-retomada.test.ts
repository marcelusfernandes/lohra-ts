import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { OrchestrationCore, type CollectResult } from "../src/orchestration/core.js";
import { CapacityRepository } from "../src/state/capacity-repository.js";
import { AuditRepository, openStateDatabase } from "../src/state/index.js";
import { ActivityId, storedActivity, type PublicActivity } from "../src/watch/activity.js";
import { ActivityProducer } from "../src/watch/producer.js";
import { WorkflowActivity } from "../src/watch/workflow-activity.js";
import { AuditTrail } from "../src/workflow/audit-trail.js";
import { OrchestrationChildRuntime } from "../src/workflow/orchestration-runtime.js";
import { productionOwnershipStore } from "../src/workflow/ownership-store.js";
import type { CausalContext } from "../src/workflow/runtime.js";
import { WorkflowService } from "../src/workflow/service.js";

const secret = "canario_privado";
const result: CollectResult = {
  status: "complete",
  output: secret,
  tokensIn: 1,
  tokensOut: 1,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  model: secret,
  provider: secret,
  errorKind: null,
  retryAfter: null,
};

function monitor(fail = false) {
  const events: PublicActivity[] = [];
  const producer = new ActivityProducer({
    now: () => 1000,
    publish(event) {
      if (fail) throw new Error(secret);
      events.push(event);
    },
  });
  const root = {
    relation: "root" as const,
    profile: new ActivityId("profile"),
    session: new ActivityId("session"),
    task: new ActivityId("task"),
    agent: new ActivityId("agent"),
    turn: new ActivityId("turn"),
    attemptId: new ActivityId("attempt"),
  };
  const host = { producer, parent: () => root };
  return { events, host, producer, activity: new WorkflowActivity(host) };
}

function fixture(mode: "on" | "off" | "error" = "on", limited = false) {
  const home = mkdtempSync(join(tmpdir(), "lohra-retomada-"));
  const db = openStateDatabase(join(home, "state.db"));
  const repo = new AuditRepository(db.database);
  const auditTrail = new AuditTrail(repo);
  const observation = monitor(mode === "error");
  const activity = mode === "off" ? undefined : observation.activity;
  let index = 0;
  const idSource = () => secret + String(++index);
  let entered!: () => void;
  const first = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let count = 0;
  const core = new OrchestrationCore({
    maxParallel: 2,
    maxSubsessions: 3,
    idSource,
    buildSubagentPrompt: () => secret,
    async runChild(id, config, _prompt, _drain, signal) {
      activity?.child(config, id);
      if (++count > 1) return result;
      entered();
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            resolve();
          },
          { once: true },
        );
      });
      return { ...result, status: "interrupted" };
    },
  });
  const capacity = limited
    ? {
        repo: new CapacityRepository(db.database, 1),
        origin: secret,
        canStart: () => true,
        wait: { attempts: 3, intervalMs: 1 },
      }
    : undefined;
  const effect = vi.fn(() => Promise.resolve(secret));
  const runtime = new OrchestrationChildRuntime(core, effect, capacity, activity);
  const service = new WorkflowService({
    runtime,
    homeRoot: home,
    environment: {},
    store: productionOwnershipStore(db.database),
    auditTrail,
    idSource,
    ...(activity && { onEvent: activity.observe() }),
  });
  onTestFinished(async () => {
    await service.shutdown();
    await core.shutdown(home);
    await auditTrail.shutdown();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  return {
    ...observation,
    first,
    service,
    runtime,
    effect,
    auditTrail,
    repo,
    database: db.database,
  };
}

function unique(events: PublicActivity[], key: string) {
  return new Set(events.map((event) => event[key]));
}

it("retoma o mesmo run e a tarefa do segmento após pausa e conclusão durável", async () => {
  const { service, events, auditTrail, repo } = fixture();
  const spec = {
    meta: { name: "teste" },
    nodes: [{ id: "gate", type: "checkpoint", prompt: secret }],
  };
  const first = service.start(spec);
  if ("error" in first) throw new Error(first.error);
  const runId = first.run_id;
  expect(await service.status(runId, true)).toMatchObject({ status: "paused" });
  for (let i = 0; i < 2; i++) {
    expect(
      await service.runAndWait(
        null,
        {},
        { resumeRunId: runId, checkpointAnswers: { gate: "sim" } },
      ),
    ).toMatchObject({ status: "complete" });
  }
  await auditTrail.flush();
  const audit = repo.query({ runId }).events;
  expect(new Set(audit.map((row) => row.identity.segment_id))).toHaveLength(3);
  const tasks = events.filter((e) => e.subject === "task" && e.agent === null);
  expect(tasks.map((e) => e.phase)).toEqual([
    "started",
    "paused",
    "resumed",
    "completed",
    "resumed",
    "completed",
  ]);
  expect(unique(tasks, "segment")).toHaveLength(3);
  expect(unique(tasks, "attemptId")).toHaveLength(3);
  expect(unique(tasks, "run")).toHaveLength(1);
  expect(unique(tasks, "task")).toHaveLength(1);
  expect(tasks.map(storedActivity)).toEqual(tasks);
  expect(JSON.stringify(events)).not.toContain(secret);
});

it("retoma o run cancelado e a posição da folha com novo filho e nova tentativa", async () => {
  const { service, events, first } = fixture();
  const started = service.start({
    meta: { name: "teste" },
    nodes: [{ id: "etapa", type: "agent", prompt: secret }],
  });
  if ("error" in started) throw new Error(started.error);
  await first;
  // O motor adiciona o filho ao conjunto cancelável após o retorno de spawn.
  await setImmediate();
  expect(await service.cancel(started.run_id)).toMatchObject({ status: "cancelled" });
  expect(await service.runAndWait(null, {}, { resumeRunId: started.run_id })).toMatchObject({
    status: "complete",
  });
  const children = events.filter((e) => e.phase === "assigned");
  expect(children).toHaveLength(2);
  for (const key of ["segment", "attemptId", "agent"])
    expect(unique(children, key)).toHaveLength(2);
  expect(unique(children, "run")).toHaveLength(1);
  expect(unique(children, "step")).toHaveLength(1);
  expect(children.map(storedActivity)).toEqual(children);
  expect(JSON.stringify(events)).not.toContain(secret);
});

const cc: CausalContext = {
  runId: secret,
  segmentId: secret,
  nodePath: ["a/b", "c"],
  role: secret,
  cellId: secret,
  attempt: 0,
  turn: 0,
};

function position(activity: WorkflowActivity, patch: Partial<CausalContext> = {}) {
  const context = activity.call({ ...cc, ...patch })?.context;
  if (!context) throw new Error("sem contexto");
  return {
    run: ActivityId.read(context.run, "run"),
    step: ActivityId.read(context.step, "step"),
  };
}

it("separa papéis, observadores, caminhos e índices, repetindo a posição entre aquisições", () => {
  const { activity, host } = monitor();
  const start = position(activity);
  const inputs = [
    { runId: secret + "2" },
    { role: "call" },
    { nodePath: ["a", "b/c"] },
    { nodePath: ["a/b", "c", ""] },
    { itemIndex: 0 },
    { stageIndex: 0 },
    { itemIndex: 0, stageIndex: 0 },
    { nodePath: [String.fromCharCode(0xd800)] },
    { nodePath: ["\ufffd"] },
  ];
  const other = position(new WorkflowActivity(host));
  const steps = [start, other, ...inputs.map((patch) => position(activity, patch))].map(
    (p) => p.step,
  );
  expect(new Set(steps)).toHaveLength(steps.length);
  expect(other.run).not.toBe(start.run);
  expect(start.run).not.toBe(start.step);
  activity.end(cc.runId, cc.segmentId, "complete");
  expect(position(activity, { attempt: 1, turn: 1, cellId: "outra", segmentId: "novo" })).toEqual(
    start,
  );
});

it("libera aquisições pausadas sem expulsar vínculos ativos nem reter o histórico", async () => {
  const { activity, producer } = monitor();
  const active = position(activity);
  const segment = activity.call(cc)?.context.segment;
  activity.begin(cc.runId, "paralelo", 2);
  activity.end(cc.runId, "paralelo", "complete");
  const paused = position(activity, { runId: "0" });
  for (let n = 0; n < 4097; ++n) {
    const run = String(n);
    activity.begin(run, cc.segmentId, 1);
    activity.end(run, cc.segmentId, "paused");
    if (n % 128 === 0) await setImmediate();
  }
  expect(producer.failure).toBeUndefined();
  expect(position(activity)).toEqual(active);
  expect(activity.call(cc)?.context.segment).toBe(segment);
  expect(position(activity, { runId: "0", segmentId: "outro" })).toEqual(paused);
});

it.each(["runId", "segmentId"] as const)("mantém o teto de aquisições ativas por %s", (key) => {
  const { activity, producer } = monitor();
  const first = activity.call(cc)?.context.segment;
  for (let i = 1; i < 4096; ++i) position(activity, { [key]: String(i) });
  expect(activity.call(cc)?.context.segment).toBe(first);
  expect(producer.failure).toBeUndefined();
  expect(activity.call({ ...cc, [key]: "excedente" })).toBeUndefined();
  expect(producer.failure).toMatchObject({ reason: "context" });
});

it("mantém o teto de posições ativas e só interrompe a observação ao excedê-lo", () => {
  const { activity, producer } = monitor();
  const first = position(activity, { itemIndex: 0 });
  for (let i = 1; i < 4096; ++i) position(activity, { itemIndex: i });
  expect(position(activity, { itemIndex: 0 })).toEqual(first);
  expect(producer.failure).toBeUndefined();
  expect(activity.call({ ...cc, itemIndex: 4096 })).toBeUndefined();
  expect(producer.failure).toMatchObject({ reason: "context" });
});

it.each([true, false])(
  "observa uma falha de sandbox antes do efeito com teto=%s",
  async (limited) => {
    async function run(mode: "on" | "off" | "error", compose: boolean) {
      const { runtime, effect, service, events, producer, repo, auditTrail, database } = fixture(
        mode,
        limited,
      );
      const call = vi.spyOn(runtime, "callTool");
      const install = runtime.installLeafSandbox.bind(runtime);
      const fail = vi.fn(() => {
        throw new Error(secret);
      });
      const wrap = vi.fn(() => (compose ? fail() : fail));
      vi.spyOn(runtime, "installLeafSandbox").mockImplementation((sandbox) =>
        install({ ...sandbox, wrap }),
      );
      const started = service.start({
        meta: { name: "teste" },
        nodes: [
          { id: "etapa", type: "call", tool: "read_file", args: { path: secret }, retries: 0 },
        ],
      });
      if ("error" in started) throw new Error(started.error);
      const status = await service.status(started.run_id, true);
      expect(status).toMatchObject({ status: "failed" });
      await auditTrail.flush();
      const rows = repo.query({ runId: started.run_id }).events;
      const audit = rows.map((e) => e.event_type);
      const pair = rows.filter((e) => e.event_type.startsWith("tool."));
      expect(pair.map((e) => e.event_type)).toEqual(["tool.started", "tool.completed"]);
      expect(pair[1]?.identity).toEqual(pair[0]?.identity);
      expect(pair[1]?.data).toEqual({ status: "error" });
      expect(call).toHaveBeenCalledOnce();
      expect(await call.mock.results[0]?.value).toEqual({
        status: "error",
        output: "ERROR: 'read_file' failed: " + secret,
      });
      expect(wrap).toHaveBeenCalledOnce();
      expect(fail).toHaveBeenCalledOnce();
      expect(effect).not.toHaveBeenCalled();
      expect(database.prepare("SELECT * FROM capacity_operations").all()).toEqual([]);
      if (mode === "on") {
        const tools = events.filter((e) => e.subject === "tool");
        expect(tools.map((e) => e.phase)).toEqual(["evaluating", "admitted", "failed"]);
        expect(unique(tools, "call")).toHaveLength(1);
        expect(unique(tools, "tool")).toEqual(new Set(["unknown"]));
        expect(tools.map(storedActivity)).toEqual(tools);
        expect(JSON.stringify(events)).not.toContain(secret);
      } else expect(events).toEqual([]);
      expect(producer.failure?.reason).toBe(mode === "error" ? "publication" : undefined);
      return audit;
    }
    const baseline = await run("off", false);
    for (const compose of [false, true]) {
      if (compose) expect(await run("off", compose)).toEqual(baseline);
      expect(await run("error", compose)).toEqual(baseline);
      expect(await run("on", compose)).toEqual(baseline);
    }
  },
);
