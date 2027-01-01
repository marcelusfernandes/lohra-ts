import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { ConversationRuntime } from "../src/conversation/index.js";
import {
  OrchestrationCore,
  type ChildRunner,
  type CollectResult,
} from "../src/orchestration/core.js";
import { RequestRepository } from "../src/server/request-repository.js";
import { CapacityRepository } from "../src/state/capacity-repository.js";
import {
  AuditRepository,
  LockRepository,
  openStateDatabase,
  WorkflowRepository,
} from "../src/state/index.js";
import { withToolCapacity } from "../src/tools/capacity.js";
import { createChildDispatch } from "../src/tools/child.js";
import { RegistryToolDispatcher } from "../src/tools/dispatch.js";
import { toolError, toolResult } from "../src/tools/envelope.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { builtin } from "../src/tools/tool-activity.js";
import type { ToolHandler } from "../src/tools/types.js";
import { ActivityId, type PublicActivity } from "../src/watch/activity.js";
import { ActivityProducer } from "../src/watch/producer.js";
import { WorkflowActivity } from "../src/watch/workflow-activity.js";
import { AuditTrail } from "../src/workflow/audit-trail.js";
import { WorkflowLiveTail } from "../src/workflow/live-tail.js";
import { OrchestrationChildRuntime } from "../src/workflow/orchestration-runtime.js";
import type { CausalContext } from "../src/workflow/runtime.js";
import { WorkflowService } from "../src/workflow/service.js";

const privateId = "canario_privado";
const secret = privateId + "\x1b[2J\u202e";
const usage = {
  inputTokens: 5,
  outputTokens: 2,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
};
const result: CollectResult = {
  status: "complete",
  output: secret,
  tokensIn: 10,
  tokensOut: 4,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  model: secret,
  provider: secret,
  errorKind: null,
  retryAfter: null,
};
const cc: CausalContext = {
  runId: privateId,
  segmentId: privateId + "-s",
  nodePath: [privateId, "etapa"],
  cellId: privateId,
  role: "agent",
  attempt: 0,
  turn: 0,
};

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, wait };
}

function state() {
  const home = mkdtempSync(join(tmpdir(), "lohra-atividade-"));
  const db = openStateDatabase(join(home, "state.db"));
  onTestFinished(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, database: db.database };
}

function monitor(mode: "ok" | "off" | "error" = "ok") {
  const events: PublicActivity[] = [];
  const root = {
    relation: "root" as const,
    profile: new ActivityId("profile"),
    session: new ActivityId("session"),
    task: new ActivityId("task"),
    agent: new ActivityId("agent"),
    turn: new ActivityId("turn"),
    attemptId: new ActivityId("attempt"),
  };
  const producer = new ActivityProducer({
    now: () => 1000,
    publish(event) {
      if (mode === "error") throw new Error(secret);
      events.push(event);
    },
  });
  const host = mode === "off" ? undefined : { producer, parent: () => root };
  const activity = host && new WorkflowActivity(host);
  const tools = () => events.filter((e) => e.subject === "tool");
  return { events, host, producer, activity, tools, root };
}

function pool(runChild: ChildRunner, host?: ReturnType<typeof monitor>["host"]) {
  let id = 0;
  return new OrchestrationCore({
    runChild,
    maxParallel: 3,
    maxSubsessions: 6,
    buildSubagentPrompt: () => secret,
    idSource: () => privateId + String(++id),
    ...(host && { activity: host }),
  });
}

function register(handler: ToolHandler, known = true) {
  const registry = new ToolRegistry();
  registry.register({
    name: "read_file",
    toolset: "read_file",
    schema: { description: secret, parameters: {} },
    handler: known ? builtin("read_file", handler) : handler,
  });
  return registry;
}

function phases(events: PublicActivity[], call: unknown) {
  return events.filter((e) => e.call === call).map((e) => e.phase);
}

async function mixed(mode: "ok" | "off" | "error", input: string) {
  const { home, database } = state();
  const { events, producer, activity, tools, host, root } = monitor(mode);
  const a = gate(),
    b = gate(),
    direct = gate(),
    model = gate();
  const path = join(input, privateId);
  writeFileSync(path, secret);
  const policyPath = join(home, "policy.json");
  writeFileSync(policyPath, JSON.stringify({ fs_allow: [input] }));
  const effects: unknown[] = [];
  const registry = register(async (args) => {
    effects.push(args.slot);
    const data = readFileSync(String(args.path), "utf8");
    if (args.slot === "A") await a.wait;
    if (args.slot === "B") {
      await b.wait;
      return toolError(data);
    }
    return toolResult({ data });
  });
  const dispatch = registry.dispatch.bind(registry);
  const attempts: unknown[] = [];
  const core = pool(async (id, config, _prompt, _drain, signal, _interrupts, avulso) => {
    const leaf = activity?.child(config, id);
    if (!config.wrapDispatch) {
      expect(leaf).toBeUndefined();
      expect(!!avulso).toBe(!!host);
      await direct.wait;
      return result;
    }
    expect(avulso).toBeUndefined();
    const child = config.wrapDispatch(createChildDispatch(dispatch), id);
    const repository = new RequestRepository([]);
    const delivered = vi.spyOn(repository, "commitTurn");
    let n = 0;
    const turn = new ConversationRuntime({
      ...(leaf && { activity: leaf }),
      repository,
      idSource: () => privateId,
      clock: () => 1000,
      environment: {},
      promptSnapshot: () => secret,
      toolDefinitions: registry.getDefinitions(),
      toolDispatcher: new RegistryToolDispatcher(child),
      transport: {
        close: () => undefined,
        complete: async () => {
          await model.wait;
          const toolCalls = n++
            ? []
            : ["A", "B", "negada"].map((slot) => ({
                id: secret,
                name: "read_file",
                providerData: null,
                arguments: JSON.stringify({
                  path: slot === "negada" ? join(home, "..", privateId) : path,
                  slot,
                  key: secret,
                }),
              }));
          return {
            content: secret,
            reasoning: secret,
            providerData: null,
            usage,
            toolCalls,
            finishReason: toolCalls.length ? "tool_calls" : "stop",
          };
        },
      },
    });
    const outcome = await turn.runTurn({
      input: secret,
      provider: secret,
      model: secret,
      cwd: home,
      signal,
    });
    attempts.push(
      outcome.usageTotal,
      outcome.toolCalls?.map((t) => t.result),
      delivered.mock.calls.length,
    );
    return result;
  }, host);
  const runtime = new OrchestrationChildRuntime(core, dispatch, undefined, activity);
  const audit = new AuditRepository(database);
  const trail = new AuditTrail(audit);
  const live: unknown[] = [],
    forwarded: unknown[] = [];
  const tail = new WorkflowLiveTail();
  const forward = (e: unknown) => forwarded.push(e);
  let seq = 0;
  const repository = new WorkflowRepository(database);
  const service = new WorkflowService({
    runtime,
    auditTrail: trail,
    homeRoot: home,
    policyPath,
    store: {
      database,
      repository,
      locks: new LockRepository(database),
      holder: privateId,
      ttl: 900,
      ownershipOf: () => ({ fence: 0, holder: privateId, now: 1000 }),
    },
    idSource: () => privateId + "id" + String(++seq),
    onLiveEvent: (e) => {
      live.push(e);
      tail.push(e);
    },
    onEvent: activity ? activity.observe(forward) : forward,
  });
  const id = core.spawn({ prompt: secret }).subId;
  const started = service.start({
    meta: { name: privateId },
    nodes: [
      { id: "privado1", type: "agent", prompt: secret },
      {
        id: "privado2",
        type: "call",
        tool: "read_file",
        args: { path, slot: "C" },
        depends_on: ["privado1"],
      },
    ],
  });
  if ("error" in started) throw new Error(started.error);
  const runId = started.run_id;
  try {
    await setImmediate();
    const cursor = tail.snapshot(runId);
    if (mode === "ok") {
      expect(
        events.some(
          (e) => e.subject === "task" && e.relation === "workflow" && e.phase === "assigned",
        ),
      ).toBe(true);
      expect(events.some((e) => e.subject === "provider" && e.waitingFor === "provider")).toBe(
        true,
      );
      expect(events.some((e) => e.subject === "task" && e.waitingFor === "child")).toBe(true);
      expect(tools()).toEqual([]);
    }
    model.release();
    await setImmediate();
    expect(effects).toEqual(["A", "B"]);
    const starts = tools().filter((e) => e.phase === "started");
    if (mode === "ok") {
      expect(starts.map((e) => e.tool)).toEqual(["read_file", "read_file"]);
      expect(starts[0]?.call).not.toBe(starts[1]?.call);
      const denied = tools().find((e) => e.phase === "refused");
      expect(phases(tools(), denied?.call)).toEqual(["evaluating", "admitted", "refused"]);
      expect(new Set(tools().map((e) => e.call)).size).toBe(3);
      expect(starts[0]).toMatchObject({
        attempt: 0,
        relation: "workflow",
        parent: ActivityId.read(root.agent, "agent"),
      });
      for (const key of [
        "attemptId",
        "session",
        "turn",
        "agent",
        "task",
        "segment",
        "step",
        "run",
      ]) {
        const linked = events.filter((e) => e.subject === "provider" || e.subject === "tool");
        expect(new Set(linked.map((e) => e[key])).size).toBe(1);
        expect(starts[0]?.[key]).toEqual(expect.any(String));
      }
    }
    b.release();
    await setImmediate();
    if (mode === "ok") {
      expect(phases(tools(), starts[1]?.call)).toEqual([
        "evaluating",
        "admitted",
        "started",
        "failed",
      ]);
      expect(phases(tools(), starts[0]?.call)).toEqual(["evaluating", "admitted", "started"]);
    }
    a.release();
    direct.release();
    const delegated = await core.collect(id, true);
    const status = await service.status(runId, true);
    expect(status).toMatchObject({ status: "complete" });
    expect(effects).toEqual(["A", "B", "C"]);
    const page = audit.query({ runId, limit: 64 });
    const auditStarts = page.events.filter((e) => e.event_type === "tool.started");
    expect(auditStarts.flatMap((e) => e.identity.node_path)).toEqual([
      "privado1",
      "privado1",
      "privado1",
      "privado2",
    ]);
    expect(auditStarts[0]?.identity).toMatchObject({ sub_id: privateId + "2", attempt: 0 });
    expect(new Set(auditStarts.map((e) => e.identity.segment_id)).size).toBe(1);
    if (mode === "ok") {
      const noAgent = tools().filter((e) => e.agent === null);
      expect(noAgent.map((e) => e.phase)).toEqual([
        "evaluating",
        "admitted",
        "started",
        "completed",
      ]);
      expect(noAgent[0]).toMatchObject({
        segment: starts[0]?.segment,
        run: starts[0]?.run,
        relation: "workflow",
        session: ActivityId.read(root.session, "session"),
      });
      expect(noAgent[0]?.step).not.toBe(starts[0]?.step);
      expect(phases(tools(), starts[0]?.call)).toEqual([
        "evaluating",
        "admitted",
        "started",
        "completed",
      ]);
      const directEvents = events.filter((e) => e.relation === "direct");
      expect(directEvents.map((e) => e.phase)).toEqual([
        "assigned",
        "admitted",
        "started",
        "completed",
      ]);
      expect(
        directEvents.every(
          (e) =>
            e.parent === starts[0]?.parent &&
            !Object.hasOwn(e, "run") &&
            e.agent !== starts[0]?.agent,
        ),
      ).toBe(true);
      expect(
        events.every((e, i) => e.seq === i && e.origin === events[0]?.origin && Object.isFrozen(e)),
      ).toBe(true);
      expect(JSON.stringify(events)).not.toMatch(/canario_privado|privado[12]|\u202e/u);
    }
    const ledger = page.events.map(({ seq, identity, event_type, data }) => ({
      seq,
      identity,
      event_type,
      data,
    }));
    return {
      failure: producer.failure,
      visible: {
        cursor,
        final: tail.snapshot(runId, cursor.next),
        effects,
        attempts,
        ledger,
        live,
        forwarded,
        delegated,
        budget: repository.getRunSpend(runId),
      },
    };
  } finally {
    model.release();
    a.release();
    b.release();
    direct.release();
    await service.status(runId, true);
    await service.shutdown();
  }
}

it("mantém o cursor, orçamento, entrega, efeitos e auditoria com dois despachos invertidos, recusa, call e delegação na mesma sessão", async () => {
  const input = state().home;
  const baseline = await mixed("off", input);
  const watched = await mixed("ok", input);
  expect(watched.failure).toBeUndefined();
  expect(watched.visible).toEqual(baseline.visible);
  const failed = await mixed("error", input);
  expect(failed.failure).toMatchObject({
    subject: "observation",
    phase: "unavailable",
    reason: "publication",
  });
  expect(failed.visible).toEqual(baseline.visible);
});

it("pausa e retoma o mesmo run em outro segmento e mantém o turno da entrada", async () => {
  const { home, database } = state();
  const { events, root, activity } = monitor();
  const runtime = new OrchestrationChildRuntime(
    pool(() => Promise.resolve(result)),
    undefined,
    undefined,
    activity,
  );
  const service = new WorkflowService({
    runtime,
    homeRoot: home,
    ...(activity && { onEvent: activity.observe() }),
    store: {
      database,
      repository: new WorkflowRepository(database),
      locks: new LockRepository(database),
      holder: privateId,
      ttl: 900,
      ownershipOf: () => ({ fence: 0, holder: privateId, now: 1000 }),
    },
  });
  try {
    const firstTurn = root.turn;
    const started = service.start({
      meta: { name: privateId },
      nodes: [{ id: "gate", type: "checkpoint", prompt: secret }],
    });
    if ("error" in started) throw new Error(started.error);
    root.turn = new ActivityId("turn");
    await service.status(started.run_id, true);
    const resumed = service.start(
      null,
      {},
      { resumeRunId: started.run_id, checkpointAnswers: { gate: "sim" } },
    );
    if ("error" in resumed) throw new Error(resumed.error);
    await service.status(resumed.run_id, true);
    const segments = events.filter((e) => e.subject === "task" && e.agent === null);
    expect(segments.map((e) => e.phase)).toEqual(["started", "paused", "resumed", "completed"]);
    expect(segments.map((e) => e.attempt)).toEqual([1, 1, 2, 2]);
    expect(new Set(segments.map((e) => e.run)).size).toBe(1);
    expect(segments[0]?.segment).not.toBe(segments[2]?.segment);
    expect(segments[0]?.attemptId).not.toBe(segments[2]?.attemptId);
    expect(segments[1]).toMatchObject({
      turn: ActivityId.read(firstTurn, "turn"),
      segment: segments[0]?.segment,
    });
    expect(segments[3]).toMatchObject({
      turn: ActivityId.read(root.turn, "turn"),
      segment: segments[2]?.segment,
    });
  } finally {
    await service.shutdown();
  }
});

it("associa pelo host sem laço, inclusive reorientação e duas chamadas com o mesmo argumento congelado", async () => {
  const { activity, events, tools } = monitor();
  const args = Object.freeze({ path: secret, run: secret, tool: "terminal" });
  const received: unknown[] = [];
  const a = gate(),
    b = gate();
  const registry = register(async (input) => {
    received.push(input);
    if (received.length === 1) {
      await a.wait;
      return toolError(secret);
    }
    if (received.length === 2) await b.wait;
    return toolResult();
  });
  const core = pool(async (id, config) => {
    const child = config.wrapDispatch?.(createChildDispatch(registry.dispatch.bind(registry)), id);
    if (!child) throw new Error("sem vínculo");
    await Promise.all([child("read_file", args), child("read_file", args)]);
    return result;
  });
  const runtime = new OrchestrationChildRuntime(core, undefined, undefined, activity);
  runtime.installLeafSandbox({ runId: cc.runId, fence: 1, wrap: (base) => base });
  const id = runtime.spawn({ prompt: secret, causalContext: cc });
  const pending = runtime.collect(id, { wait: true, timeoutSeconds: 1 });
  await setImmediate();
  const starts = tools().filter((e) => e.phase === "started");
  b.release();
  await setImmediate();
  a.release();
  await pending;
  expect(starts).toHaveLength(2);
  expect(
    tools()
      .slice(-2)
      .map((e) => [e.phase, e.call]),
  ).toEqual([
    ["completed", starts[1]?.call],
    ["failed", starts[0]?.call],
  ]);
  expect(runtime.steerOutcome(id, secret, { ...cc, attempt: 3 })).toEqual({ queued: false });
  expect((await runtime.collect(id, { wait: true, timeoutSeconds: 1 })).usage?.inputTokens).toBe(
    20,
  );
  await setImmediate();
  const attempts = tools().filter((e) => e.phase === "started");
  expect(attempts.map((e) => e.attempt)).toEqual([0, 0, 3, 3]);
  expect(new Set(attempts.map((e) => e.attemptId)).size).toBe(2);
  for (const key of ["agent", "session", "task", "step", "segment", "run"])
    expect(new Set(attempts.map((e) => e[key])).size).toBe(1);
  expect(received).toHaveLength(4);
  expect(received.every((v) => v === args)).toBe(true);
  expect(events.filter((e) => e.subject === "task" && e.phase === "completed")).toHaveLength(2);
  expect(JSON.stringify(events)).not.toContain(privateId);
});

function capacityFixture(handler: ToolHandler, known = true) {
  const { database } = state();
  const repo = new CapacityRepository(database, 1);
  const controller = new AbortController();
  let live = true;
  const capacity = {
    repo,
    origin: privateId,
    signal: controller.signal,
    canStart: () => live,
    wait: { attempts: 120, intervalMs: 4 },
  };
  const registry = register(handler, known);
  const { activity, tools } = monitor();
  const runtime = new OrchestrationChildRuntime(
    pool(() => Promise.resolve(result)),
    withToolCapacity(registry.dispatch.bind(registry), capacity, registry),
    capacity,
    activity,
  );
  const operations = () =>
    database.prepare("SELECT phase FROM capacity_operations ORDER BY generation").pluck().all();
  const request = {
    name: "read_file",
    args: { path: secret },
    causalContext: cc,
    timeoutSeconds: 2,
  };
  return {
    runtime,
    operations,
    request,
    tools,
    controller,
    revoke: () => {
      live = false;
    },
  };
}

it("não transforma timeout do pai em baixa física nem confunde a segunda chamada na fila com a primeira", async () => {
  const entered = gate(),
    wait = gate();
  let count = 0;
  const { runtime, operations, request, tools, controller } = capacityFixture(async () => {
    count++;
    entered.release();
    await wait.wait;
    return toolResult();
  });
  runtime.installLeafSandbox({ runId: cc.runId, fence: 1, wrap: (base) => base });
  try {
    const slow = runtime.callTool({ ...request, timeoutSeconds: 0.08 });
    await entered.wait;
    expect((await slow).status).toBe("timeout");
    const queued = runtime.callTool({ ...request, causalContext: { ...cc, attempt: 1 } });
    await setImmediate();
    expect(operations()).toEqual(["active", "queued"]);
    const late = tools().filter((e) => e.attempt === 0);
    expect(late.map((e) => e.phase)).toEqual([
      "evaluating",
      "admitted",
      "started",
      "cancel_requested",
    ]);
    controller.abort();
    expect((await queued).status).toBe("error");
    await setImmediate();
    expect(operations()).toEqual(["active"]);
    expect(
      tools()
        .filter((e) => e.attempt === 1)
        .map((e) => e.phase),
    ).toEqual(["evaluating", "admitted", "cancel_requested", "cancelled"]);
    wait.release();
    await setImmediate();
    expect(operations()).toEqual([]);
    expect(count).toBe(1);
    expect(tools().at(-1)).toMatchObject({ call: late[0]?.call, phase: "completed" });
  } finally {
    wait.release();
  }
});

it("recusa na lista, instalação, sandbox e última autorização sem contar trabalho", async () => {
  const effect = vi.fn(() => toolResult());
  const { runtime, request, tools, revoke, operations } = capacityFixture(effect);
  expect((await runtime.callTool({ ...request, name: "terminal" })).status).toBe("denied");
  expect((await runtime.callTool(request)).status).toBe("denied");
  runtime.installLeafSandbox({ runId: cc.runId, fence: 1, wrap: () => () => secret });
  expect((await runtime.callTool(request)).status).toBe("denied");
  runtime.installLeafSandbox({
    runId: cc.runId,
    fence: 2,
    wrap: (base) => (name, args) => {
      revoke();
      return base(name, args);
    },
  });
  expect((await runtime.callTool(request)).status).toBe("error");
  await setImmediate();
  expect(operations()).toEqual([]);
  expect(effect).not.toHaveBeenCalled();
  expect(tools().filter((e) => e.phase === "refused")).toHaveLength(4);
  expect(tools().some((e) => e.phase === "started")).toBe(false);
});

it("um nome e um envelope de sucesso sem vínculo físico não provam entrada", async () => {
  const { runtime, request, tools } = capacityFixture(() => toolResult({ secret }), false);
  runtime.installLeafSandbox({ runId: cc.runId, fence: 1, wrap: (base) => base });
  expect((await runtime.callTool(request)).status).toBe("ok");
  expect(tools().map((e) => [e.phase, e.tool])).toEqual([
    ["evaluating", "unknown"],
    ["admitted", "unknown"],
    ["returned", "unknown"],
  ]);
});

it("não mistura dois agentes paralelos com o mesmo nome de etapa em ramos diferentes", async () => {
  const { activity, events, tools } = monitor();
  const first = gate(),
    second = gate();
  const registry = register(async (args) => {
    await (args.index === 1 ? first : second).wait;
    return toolResult();
  });
  const core = pool(async (id, config) => {
    const leaf = activity?.child(config, id);
    if (!leaf || !config.wrapDispatch) throw new Error("sem folha");
    const dispatch = config.wrapDispatch(createChildDispatch(registry.dispatch.bind(registry)), id);
    await dispatch("read_file", { index: id.endsWith("1") ? 1 : 2 });
    return id.endsWith("1") ? { ...result, status: "error" } : result;
  });
  const runtime = new OrchestrationChildRuntime(core, undefined, undefined, activity);
  runtime.installLeafSandbox({ runId: cc.runId, fence: 1, wrap: (base) => base });
  const ids = [cc, { ...cc, nodePath: ["outro", "etapa"] }].map((causalContext) =>
    runtime.spawn({ prompt: secret, causalContext }),
  );
  const pending = ids.map((id) => runtime.collect(id, { wait: true, timeoutSeconds: 2 }));
  await setImmediate();
  second.release();
  await setImmediate();
  first.release();
  await Promise.all(pending);
  const starts = tools().filter((e) => e.phase === "started");
  expect(starts).toHaveLength(2);
  expect(starts[0]?.agent).not.toBe(starts[1]?.agent);
  expect(starts[0]?.step).not.toBe(starts[1]?.step);
  expect(
    tools()
      .slice(-2)
      .map((e) => e.agent),
  ).toEqual([starts[1]?.agent, starts[0]?.agent]);
  expect(
    events.filter((e) => e.subject === "task" && e.phase === "failed").map((e) => e.agent),
  ).toEqual([starts[0]?.agent]);
});

it("recusa a associação da entrada de uma folha à identidade de outra, sem repetir o despacho", async () => {
  const { activity, tools } = monitor();
  const effect = vi.fn(() => toolResult());
  const registry = register(effect);
  const start = gate();
  let other = "";
  const core = pool(async (id, config) => {
    await start.wait;
    if (id !== other) {
      expect(activity?.child(config, other)).toBeUndefined();
      const wrong = config.wrapDispatch?.(
        createChildDispatch(registry.dispatch.bind(registry)),
        other,
      );
      await wrong?.("read_file", {});
    }
    return result;
  });
  const runtime = new OrchestrationChildRuntime(core, undefined, undefined, activity);
  runtime.installLeafSandbox({ runId: cc.runId, fence: 1, wrap: (base) => base });
  const first = runtime.spawn({ prompt: secret, causalContext: cc });
  other = runtime.spawn({ prompt: secret, causalContext: { ...cc, stageIndex: 1 } });
  start.release();
  await Promise.all(
    [first, other].map((id) => runtime.collect(id, { wait: true, timeoutSeconds: 1 })),
  );
  expect(effect).toHaveBeenCalledOnce();
  expect(tools()).toEqual([]);
});

it("distingue cancelamento antes da entrada e depois do início sem depender de collect extra", async () => {
  const { activity, events } = monitor();
  const core = pool(async (id, config, _prompt, _drain, signal) => {
    activity?.child(config, id);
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
  });
  const runtime = new OrchestrationChildRuntime(core, undefined, undefined, activity);
  const before = runtime.spawn({ prompt: secret, causalContext: cc });
  await runtime.cancel(before);
  const during = runtime.spawn({ prompt: secret, causalContext: { ...cc, attempt: 1 } });
  await setImmediate();
  await runtime.cancel(during);
  await setImmediate();
  expect(events.filter((e) => e.attempt === 0).map((e) => e.phase)).toEqual([
    "assigned",
    "cancel_requested",
    "cancelled",
  ]);
  expect(events.filter((e) => e.attempt === 1).map((e) => e.phase)).toEqual([
    "assigned",
    "started",
    "cancel_requested",
    "cancelled",
  ]);
});
