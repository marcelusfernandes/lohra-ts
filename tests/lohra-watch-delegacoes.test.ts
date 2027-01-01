import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  OrchestrationCore,
  type ChildRunner,
  type CollectResult,
} from "../src/orchestration/core.js";
import type {
  ChildActivity,
  DelegationActivity,
} from "../src/orchestration/delegation-activity.js";
import { delegateTaskTool, spawnSessionTool } from "../src/orchestration/tools.js";
import { ActivityId, projectActivity, type PublicActivity } from "../src/watch/activity.js";
import type { ActivityProducerOptions } from "../src/watch/producer.js";

const secret = "CANARIO_PRIVADO\x1b[2J\u202e";
const config = { prompt: secret, model: secret, provider: secret };
const result: CollectResult = {
  status: "complete",
  output: secret,
  tokensIn: 3,
  tokensOut: 2,
  cacheReadTokens: 7,
  cacheWriteTokens: 1,
  reasoningTokens: 5,
  provider: secret,
  model: secret,
  errorKind: null,
  retryAfter: null,
};
const skipped = {
  status: "interrupted",
  output: "",
  tokensIn: 0,
  tokensOut: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  provider: "unknown",
  model: "unknown",
  errorKind: "cancelled",
  retryAfter: null,
  usageUncertain: false,
};
const ids = [secret + "1", secret + "2", secret + "3"] as const;

function fixture(maxParallel = 1, activity?: DelegationActivity) {
  const handles: (ChildActivity | undefined)[] = [];
  const entered: string[] = [];
  const exited: string[] = [];
  const running = new Map<string, (answer: CollectResult) => void>();
  const signals = new Map<string, AbortSignal>();
  const inbox: number[] = [];
  let seq = 0;
  const runChild: ChildRunner = async (id, _config, _prompt, drain, signal, _interrupts, child) => {
    handles.push(child);
    entered.push(id);
    signals.set(id, signal);
    inbox.push(drain().length);
    if (signal.aborted) return { ...result, status: "interrupted" };
    const answer = await new Promise<CollectResult>((resolve) => running.set(id, resolve));
    running.delete(id);
    exited.push(id);
    return answer;
  };
  const core = new OrchestrationCore({
    runChild,
    ...(activity ? { activity } : {}),
    maxParallel,
    maxSubsessions: 3,
    idSource: () => secret + String(++seq),
    buildSubagentPrompt: () => secret,
  });
  const spawn = () => core.spawn(config).subId;
  const finish = async (id: string, answer = result) => {
    expect(running.has(id)).toBe(true);
    running.get(id)?.(answer);
    await setImmediate();
  };
  return { core, spawn, finish, signals, entered, exited, inbox, handles };
}

describe("cancelamento antes da entrada do executor (#1316)", () => {
  it("confirma a interrupção sem aguardar a vaga, preserva o uso zero e o próximo da fila", async () => {
    const { core, spawn, finish, entered } = fixture();
    const first = spawn();
    const second = spawn();
    const third = spawn();
    await setImmediate();
    expect(entered).toEqual([first]);
    expect(core.cancel(second)).toBe(true);
    await setImmediate();
    expect(await core.collect(second, false)).toMatchObject({ kind: "settled", result: skipped });
    expect(entered).toEqual([first]);
    await finish(first);
    expect(entered).toEqual([first, third]);
    await finish(third);
    expect(await core.collect(second, true)).toMatchObject({ kind: "settled", result: skipped });
  });

  it("descarta a orientação cancelada antes de reabrir a mesma sessão", async () => {
    const { core, spawn, finish, entered, inbox } = fixture();
    const first = spawn();
    const second = spawn();
    expect(core.steer(second, secret)).toEqual({ queued: true });
    core.cancel(second);
    await setImmediate();
    await finish(first);
    expect(entered).toEqual([first]);
    expect(core.steer(second, "reabrir")).toEqual({ queued: false });
    await setImmediate();
    expect(entered).toEqual([first, second]);
    expect(inbox).toEqual([0, 0]);
    await finish(second);
  });

  it("não despacha após cancelamento síncrono, mesmo com uma vaga disponível", async () => {
    const { core, spawn, finish, entered } = fixture();
    const first = spawn();
    core.cancel(first);
    const second = spawn();
    await setImmediate();
    expect(entered).toEqual([second]);
    expect(await core.collect(first, true)).toMatchObject({ kind: "settled", result: skipped });
    await finish(second);
  });

  it("drena só quem entrou e registra a interrupção dos três no shutdown", async () => {
    const { core, spawn, finish, entered, signals } = fixture();
    const home = mkdtempSync(join(tmpdir(), "watch-shutdown-"));
    try {
      const first = spawn();
      const second = spawn();
      const third = spawn();
      await setImmediate();
      const done = core.shutdown(home);
      expect(signals.get(first)?.aborted).toBe(true);
      await setImmediate();
      expect(await core.collect(second, false)).toMatchObject({ result: skipped });
      expect(await core.collect(third, false)).toMatchObject({ result: skipped });
      await finish(first, { ...result, status: "interrupted" });
      await done;
      expect(entered).toEqual([first]);
      expect(
        readFileSync(join(home, "logs/orchestration.log"), "utf8").trim().split("\n"),
      ).toHaveLength(3);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

function root() {
  return {
    relation: "root",
    profile: new ActivityId("profile"),
    session: new ActivityId("session"),
    agent: new ActivityId("agent"),
    task: new ActivityId("task"),
    turn: new ActivityId("turn"),
    attemptId: new ActivityId("attempt"),
    attempt: 0,
  } as const;
}

async function observe(options?: Partial<ActivityProducerOptions>) {
  const { ActivityProducer } = await import("../src/watch/producer.js");
  const events: PublicActivity[] = [];
  const producer = new ActivityProducer({
    publish: (event) => events.push(event),
    now: () => 42,
    ...options,
  });
  const context = root();
  const activity = { producer, parent: () => context };
  const phases = (agent: unknown) => events.filter((e) => e.agent === agent).map((e) => e.phase);
  const find = (phase: string) => events.filter((e) => e.phase === phase);
  return { activity, producer, context, events, phases, find };
}

describe("atividade de delegações diretas (#1316)", () => {
  it("mostra uma entrada e duas esperas antes da resposta, retira a segunda e orienta a terceira", async () => {
    const { activity, events, context, phases, find } = await observe();
    const { core, entered, finish, inbox, handles } = fixture(1, activity);
    for (const id of ids) {
      expect(await spawnSessionTool(core, { get: () => Promise.resolve() }, config)).toContain(
        JSON.stringify(id),
      );
    }
    await setImmediate();
    expect(entered).toEqual([ids[0]]);
    const assigned = find("assigned");
    expect(assigned).toHaveLength(3);
    const [a, b, c] = assigned.map((e) => e.agent);
    expect(phases(a)).toEqual(["assigned", "admitted", "started"]);
    expect(phases(b)).toEqual(["assigned", "queued"]);
    expect(phases(c)).toEqual(["assigned", "queued"]);
    for (const key of ["agent", "session", "task", "attemptId", "turn"]) {
      expect(new Set(assigned.map((e) => e[key])).size).toBe(3);
    }
    expect(await core.collect(ids[1], false)).toEqual({ kind: "pending" });
    expect(core.cancel(ids[1])).toBe(true);
    expect(core.cancel(ids[1])).toBe(true);
    expect(core.steer(ids[2], secret)).toEqual({ queued: true });
    await setImmediate();
    expect(phases(b)).toEqual(["assigned", "queued", "cancel_requested", "cancelled"]);
    expect(phases(c)).toEqual(["assigned", "queued", "steered"]);
    await finish(ids[0]);
    expect(entered).toEqual([ids[0], ids[2]]);
    expect(inbox).toEqual([0, 1]);
    expect(find("completed")[0]?.seq).toBeLessThan(Number(find("admitted")[1]?.seq));
    await finish(ids[2], { ...result, status: "error", errorKind: "unknown" });
    expect(phases(c)).toEqual(["assigned", "queued", "steered", "admitted", "started", "failed"]);
    expect(handles[1]?.producer).toBe(activity.producer);
    expect(ActivityId.read(handles[1]?.context.agent, "agent")).toBe(c);
    expect(ActivityId.read(handles[1]?.context.attemptId, "attempt")).toBe(assigned[2]?.attemptId);
    expect(new Set(events.map((e) => e.origin)).size).toBe(1);
    for (const [seq, event] of events.entries()) {
      expect(Object.isFrozen(event)).toBe(true);
      expect(event).toMatchObject({
        subject: "task",
        relation: "direct",
        seq,
        occurredAtMs: 42,
        attempt: 0,
        parent: ActivityId.read(context.agent, "agent"),
        profile: ActivityId.read(context.profile, "profile"),
      });
      const first = assigned.find((e) => e.agent === event.agent);
      expect(event.session).toBe(first?.session);
      expect(event.turn).toBe(first?.turn);
      expect(event.task).toBe(first?.task);
      expect(event.attemptId).toBe(first?.attemptId);
    }
    expect(JSON.stringify(events)).not.toContain("CANARIO");
  });

  it("delegate_task espera no pai, aceita término invertido e conserva a ordem dos pedidos", async () => {
    const { activity, events, context, find } = await observe();
    const { core, entered, exited, finish } = fixture(3, activity);
    const pending = delegateTaskTool(core, { tasks: ids });
    await setImmediate();
    expect(entered).toEqual(ids);
    expect(find("queued")).toHaveLength(0);
    expect(find("started")).toHaveLength(3);
    expect(find("waiting")).toHaveLength(3);
    expect(find("completed")).toHaveLength(0);
    expect(find("collected")).toHaveLength(0);
    for (const id of [...ids].reverse()) await finish(id);
    const response = await pending;
    expect(exited).toEqual([...ids].reverse());
    expect(response.indexOf(JSON.stringify(ids[0]))).toBeGreaterThan(-1);
    expect(response.indexOf(JSON.stringify(ids[0]))).toBeLessThan(
      response.indexOf(JSON.stringify(ids[1])),
    );
    expect(response.indexOf(JSON.stringify(ids[1]))).toBeLessThan(
      response.indexOf(JSON.stringify(ids[2])),
    );
    const assigned = find("assigned");
    expect(find("completed").map((e) => e.agent)).toEqual(assigned.map((e) => e.agent).reverse());
    expect(find("collected")).toHaveLength(3);
    for (const [i, e] of find("waiting").entries()) {
      const link = {
        relation: "root",
        agent: ActivityId.read(context.agent, "agent"),
        session: ActivityId.read(context.session, "session"),
        turn: ActivityId.read(context.turn, "turn"),
        child: assigned[i]?.agent,
        childAttemptId: assigned[i]?.attemptId,
      };
      expect(e).toMatchObject({ ...link, waitingFor: "child" });
      expect(find("collected")[2 - i]).toMatchObject(link);
    }
    expect(events.every((e, seq) => e.seq === seq)).toBe(true);
  });

  it.each(["interrupted", "error", "complete"] as const)(
    "o pedido de cancelamento não antecipa o resultado %s",
    async (status) => {
      const { activity, events, find } = await observe();
      const { core, spawn, finish, signals } = fixture(1, activity);
      const id = spawn();
      await setImmediate();
      expect(core.cancel(id)).toBe(true);
      expect(signals.get(id)?.aborted).toBe(true);
      await setImmediate();
      expect(events.map((e) => e.phase)).toEqual([
        "assigned",
        "admitted",
        "started",
        "cancel_requested",
      ]);
      expect(await core.collect(id, false)).toEqual({ kind: "pending" });
      const answer = { ...result, status, partial: true, usageUncertain: true };
      await finish(id, answer);
      expect(events.at(-1)?.phase).toBe(
        { complete: "completed", error: "failed", interrupted: "cancelled" }[status],
      );
      expect(await core.collect(id, true)).toEqual({ kind: "settled", result: answer });
      core.cancel(id);
      await setImmediate();
      expect(find("cancel_requested")).toHaveLength(1);
      expect(find("waiting")).toHaveLength(0);
    },
  );

  it("associa o resultado anterior ao turno anterior ao cancelar uma nova tentativa em fila", async () => {
    const { activity, find } = await observe();
    const { core, spawn, finish, entered } = fixture(1, activity);
    const id = spawn();
    await setImmediate();
    const previous = { ...result, partial: true, usageUncertain: true };
    await finish(id, previous);
    const other = spawn();
    expect(core.steer(id, secret)).toEqual({ queued: false });
    expect(await core.collect(id, false)).toEqual({ kind: "settled", result: previous });
    const pending = core.collect(id, true);
    expect(core.cancel(id)).toBe(true);
    await setImmediate();
    const initial = find("assigned")[0];
    const second = find("steered")[0];
    expect(second).toMatchObject({
      agent: initial?.agent,
      parent: initial?.parent,
      session: initial?.session,
      task: initial?.task,
      attempt: 1,
    });
    expect(second?.attemptId).not.toBe(initial?.attemptId);
    expect(second?.turn).not.toBe(initial?.turn);
    expect(find("collected")[0]?.childAttemptId).toBe(initial?.attemptId);
    expect(find("waiting")[0]?.childAttemptId).toBe(second?.attemptId);
    expect(find("cancelled")[0]?.attemptId).toBe(second?.attemptId);
    expect(find("collected")[1]?.childAttemptId).toBe(second?.attemptId);
    expect(await pending).toMatchObject({
      result: {
        status: "interrupted",
        tokensIn: 3,
        tokensOut: 2,
        cacheReadTokens: 7,
        cacheWriteTokens: 1,
        reasoningTokens: 5,
        partial: true,
        usageUncertain: true,
      },
    });
    await finish(other);
    expect(entered).toEqual([id, other]);
  });

  it("conserva referências entre pai, filho e chamada e recusa correlacionar outro perfil", async () => {
    const { activity, producer, events, context, find } = await observe();
    let parent = context;
    const { core, spawn, finish, handles } = fixture(1, { producer, parent: () => parent });
    producer.emit(context, { subject: "task", phase: "assigned" });
    const id = spawn();
    await setImmediate();
    const child = handles[0];
    if (!child) throw new Error("Falta a atividade do filho");
    child.producer.emit(child.context, {
      subject: "provider",
      call: new ActivityId("call"),
      phase: "started",
    });
    parent = { ...context, turn: new ActivityId("turn") };
    const pending = core.collect(id, true);
    parent = root();
    await finish(id);
    await pending;
    const [assigned, childAssigned, , , call, waiting, , collected] = events;
    expect(assigned?.agent).toBe(childAssigned?.parent);
    expect(call?.subject).toBe("provider");
    expect(call?.attemptId).toBe(childAssigned?.attemptId);
    expect(waiting?.turn).not.toBe(assigned?.turn);
    expect(collected?.turn).toBe(waiting?.turn);
    expect(events.every((e, index) => e.seq === index && e.origin === assigned?.origin)).toBe(true);
    expect(await core.collect(id, true)).toEqual({ kind: "settled", result });
    await setImmediate();
    expect(find("collected")).toHaveLength(1);
    expect(activity.producer.failure).toMatchObject({
      phase: "unavailable",
      subject: "observation",
    });
  });

  it("não confunde workflow com delegação direta nem emite fatos para operação recusada", async () => {
    const { activity, events, find } = await observe();
    const { core, spawn, finish, handles } = fixture(1, activity);
    const workflow = core.spawn({ ...config, workflowSandbox: true }).subId;
    await setImmediate();
    await finish(workflow);
    expect(await core.collect(workflow, true)).toEqual({ kind: "settled", result });
    expect(handles[0]).toBeUndefined();
    expect(core.cancel("inexistente")).toBe(false);
    expect(core.steer("inexistente", secret)).toBeNull();
    expect(await core.collect("inexistente", true)).toEqual({ kind: "not-found" });
    expect(events).toHaveLength(0);
    const id = spawn();
    for (let i = 0; i < 10; i++) expect(core.steer(id, secret)).toEqual({ queued: true });
    expect(core.steer(id, secret)).toMatchObject({ refused: "steer_cap" });
    await setImmediate();
    expect(find("steered")).toHaveLength(10);
    await finish(id);
  });

  it("preserva o orçamento e os efeitos sem registro ou com falha de projeção, de envio ou do pai", async () => {
    const fail = (): never => {
      throw new Error(secret);
    };
    const variants = [
      await observe(),
      await observe({ publish: fail }),
      await observe({ publish: () => Promise.reject(new Error(secret)) }),
      await observe({ now: fail }),
      await observe({ now: () => -1 }),
      await observe(),
    ];
    const run = async (activity?: DelegationActivity) => {
      const { core, finish, entered, exited } = fixture(1, activity);
      const pending = core.delegate(ids);
      await setImmediate();
      core.cancel(ids[1]);
      await finish(ids[0]);
      await finish(ids[2], { ...result, status: "error", errorKind: "unknown" });
      return { entered, exited, results: await pending };
    };
    const baseline = await run();
    expect(baseline.entered).toEqual([ids[0], ids[2]]);
    expect(baseline.results.map((r) => r.tokensIn)).toEqual([3, 0, 3]);
    for (const [index, variant] of variants.entries()) {
      const { activity, producer, events } = variant;
      const monitored = index === variants.length - 1 ? { producer, parent: fail } : activity;
      expect(await run(monitored)).toEqual(baseline);
      if (index === 0) expect(producer.failure).toBeUndefined();
      else expect(producer.failure).toMatchObject({ subject: "observation", phase: "unavailable" });
      expect(JSON.stringify([events, producer.failure])).not.toContain("CANARIO");
    }
  });

  it("propaga defeitos do executor, registra uma falha segura e libera a vaga seguinte", async () => {
    const { activity, events, find } = await observe();
    let calls = 0;
    const core = new OrchestrationCore({
      activity,
      runChild: (id) =>
        id === ids[0] ? Promise.reject(new Error(secret)) : Promise.resolve(result),
      maxParallel: 1,
      maxSubsessions: 2,
      idSource: () => secret + String(++calls),
      buildSubagentPrompt: () => secret,
    });
    const first = core.spawn(config).subId;
    const second = core.spawn(config).subId;
    await expect(core.collect(first, true)).rejects.toThrow(secret);
    expect(await core.collect(second, true)).toEqual({ kind: "settled", result });
    await setImmediate();
    expect(find("failed")).toHaveLength(1);
    expect(find("completed")).toHaveLength(1);
    expect(find("failed")[0]?.agent).toBe(find("assigned")[0]?.agent);
    expect(find("completed")[0]?.agent).toBe(find("assigned")[1]?.agent);
    expect(find("collected")).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain("CANARIO");
  });

  it("não espera uma publicação que não resolve", async () => {
    const { activity } = await observe({ publish: () => new Promise<void>(() => undefined) });
    const { core, spawn, finish } = fixture(1, activity);
    const id = spawn();
    await setImmediate();
    await finish(id);
    expect(await core.collect(id, true)).toEqual({ kind: "settled", result });
  });

  it("valida vínculos de coleta e respeita o limite inclusive com o maior identificador numérico", () => {
    const context = root();
    const link = {
      ...context,
      origin: new ActivityId("origin"),
      seq: Number.MAX_SAFE_INTEGER,
      occurredAtMs: 8_640_000_000_000_000,
      attempt: Number.MAX_SAFE_INTEGER,
      subject: "task",
      phase: "waiting",
      waitingFor: "child",
      child: new ActivityId("agent"),
      childAttemptId: new ActivityId("attempt"),
    };
    for (const event of [
      projectActivity(link),
      projectActivity({ ...link, phase: "collected", waitingFor: undefined }),
    ]) {
      expect(event.child).toBe(ActivityId.read(link.child, "agent"));
      expect(event.childAttemptId).toBe(ActivityId.read(link.childAttemptId, "attempt"));
      expect(Object.keys(event).length).toBeLessThanOrEqual(21);
      expect(Buffer.byteLength(JSON.stringify(event))).toBeLessThanOrEqual(1024);
    }
    for (const invalid of [
      { child: secret },
      { childAttemptId: secret },
      { child: undefined },
      { childAttemptId: undefined },
      { child: context.agent },
      { childAttemptId: context.attemptId },
      { waitingFor: "provider" },
      { phase: "completed", waitingFor: undefined },
      { phase: "collected", waitingFor: undefined, child: undefined, childAttemptId: undefined },
      { subject: "tool", tool: "spawn_session", call: new ActivityId("call") },
      {
        relation: "workflow",
        run: new ActivityId("run"),
        segment: new ActivityId("segment"),
        step: new ActivityId("step"),
      },
    ]) {
      const event = projectActivity({ ...link, ...invalid });
      expect(event).toMatchObject({ subject: "observation", phase: "unavailable" });
      expect(event).not.toHaveProperty("child");
      expect(event).not.toHaveProperty("childAttemptId");
      expect(JSON.stringify(event)).not.toContain("CANARIO");
    }
  });
});

describe("fronteira compartilhada do produtor", () => {
  it("não enumera material bruto nem permite que campos extras de um fato sobrescrevam o contexto", async () => {
    const { activity, context, producer, events } = await observe();
    let reads = 0;
    const unsafe = {
      ...context,
      get prompt() {
        reads++;
        throw new Error(secret);
      },
    };
    const fact = {
      subject: "provider",
      phase: "started",
      call: new ActivityId("call"),
      profile: new ActivityId("profile"),
      get output() {
        reads++;
        throw new Error(secret);
      },
    } as const;
    producer.emit(unsafe, fact);
    const { core, spawn, finish } = fixture(1, { ...activity, parent: () => unsafe });
    const first = spawn();
    const pending = core.collect(first, true);
    await setImmediate();
    await finish(first);
    await pending;
    await setImmediate();
    expect(reads).toBe(0);
    expect(producer.failure).toBeUndefined();
    expect(events[0]?.profile).toBe(ActivityId.read(context.profile, "profile"));
    expect(events.at(-1)?.phase).toBe("collected");
  });

  it("para no primeiro envio recusado e não repete o efeito", async () => {
    let deliveries = 0;
    const { activity, producer } = await observe({
      publish: () => {
        deliveries++;
        return false;
      },
    });
    const { core, entered, spawn, finish } = fixture(1, activity);
    const id = spawn();
    const pending = core.collect(id, true);
    await setImmediate();
    await finish(id);
    expect(await pending).toEqual({ kind: "settled", result });
    expect(deliveries).toBe(1);
    expect(entered).toEqual([id]);
    expect(producer.failure).toEqual({
      subject: "observation",
      phase: "unavailable",
      reason: "publication",
    });
  });

  it("limita a retenção se o receptor nunca confirma os eventos", async () => {
    let deliveries = 0;
    const { producer, context } = await observe({
      publish: () => {
        deliveries++;
        return new Promise<void>(() => undefined);
      },
    });
    for (let i = 0; i < 1024; i++) producer.emit(context, { subject: "task", phase: "steered" });
    await setImmediate();
    expect(deliveries).toBe(1024);
    expect(producer.failure).toBeUndefined();
    producer.emit(context, { subject: "task", phase: "steered" });
    await setImmediate();
    expect(deliveries).toBe(1024);
    expect(producer.failure).toEqual({
      subject: "observation",
      phase: "unavailable",
      reason: "capacity",
    });
    expect(Object.isFrozen(producer.failure)).toBe(true);
  });

  it("recusa vincular uma nova sessão mesmo dentro do mesmo perfil", async () => {
    const { producer, context, find } = await observe();
    let current = context;
    const { core, spawn, finish } = fixture(1, { producer, parent: () => current });
    const id = spawn();
    await setImmediate();
    await finish(id);
    current = { ...current, session: new ActivityId("session") };
    expect(await core.collect(id, false)).toEqual({ kind: "settled", result });
    await setImmediate();
    expect(find("collected")).toHaveLength(0);
    expect(producer.failure?.reason).toBe("context");
  });
});
