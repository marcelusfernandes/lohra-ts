import { describe, expect, it, vi } from "vitest";
import {
  buildToolCompletePayload,
  buildToolStartPayload,
} from "../src/gateway/rpc/tool-event-payload.js";
import {
  ACTIVITY_EVENT_BYTES,
  ActivityId,
  projectActivity,
  type ActivityInput,
} from "../src/watch/activity.js";

const privateText = "CANARIO_PRIVADO";
const stamp = { origin: new ActivityId("origin"), seq: 0, occurredAtMs: 1_794_000_000_123 };
const task = {
  ...stamp,
  profile: new ActivityId("profile"),
  session: new ActivityId("session"),
  turn: new ActivityId("turn"),
  agent: new ActivityId("agent"),
  task: new ActivityId("task"),
  attemptId: new ActivityId("attempt"),
  relation: "root",
  subject: "task",
  phase: "assigned",
} as const satisfies ActivityInput;
const first = {
  ...task,
  subject: "tool",
  phase: "started",
  tool: "terminal",
  call: new ActivityId("call"),
} as const satisfies ActivityInput;
const leaf = {
  ...first,
  origin: new ActivityId("origin"),
  session: new ActivityId("session"),
  turn: new ActivityId("turn"),
  agent: new ActivityId("agent"),
  parent: task.agent,
  task: new ActivityId("task"),
  attemptId: new ActivityId("attempt"),
  attempt: 0,
  relation: "workflow",
  run: new ActivityId("run"),
  segment: new ActivityId("segment"),
  step: new ActivityId("step"),
  call: new ActivityId("call"),
} as const satisfies ActivityInput;

function checkPublic(event: ReturnType<typeof projectActivity>): void {
  expect(Object.isFrozen(event)).toBe(true);
  expect(Reflect.ownKeys(event)).toEqual(Object.keys(event));
  expect(Object.keys(event).length).toBeLessThanOrEqual(21);
  for (const value of Object.values(event)) {
    expect(value === null || typeof value === "string" || typeof value === "number").toBe(true);
    expect(String(value)).not.toMatch(/CANARIO_PRIVADO|\p{Cc}|\p{Cf}/u);
  }
  expect(Buffer.byteLength(JSON.stringify(event))).toBeLessThanOrEqual(ACTIVITY_EVENT_BYTES);
}

describe("atividade segura antes da publicação (#1315)", () => {
  it("entrega ao coletor três origens e correlaciona início e fim invertidos sem o ID externo", () => {
    const privateFields = {
      id: privateText,
      tool_call_id: privateText,
      externalId: privateText,
      arguments: { token: privateText },
      error: new Error(privateText),
      result: { content: privateText },
      command: privateText,
      reasoning: privateText,
      prompt: privateText,
      taskText: privateText,
      name: "mcp_" + privateText,
      provider: privateText,
      route: privateText,
      node_path: [privateText],
      cwd: "/" + privateText,
      summary: "\x1b[2J\u202e" + privateText,
      timestamp: privateText,
    };
    const received: ReturnType<typeof projectActivity>[] = [];
    function collect(input: object): void {
      received.push(projectActivity({ ...input, ...privateFields }));
    }
    const second = { ...first, call: new ActivityId("call"), seq: 1 };
    const direct = {
      ...task,
      relation: "direct",
      origin: new ActivityId("origin"),
      parent: task.agent,
      agent: new ActivityId("agent"),
      task: new ActivityId("task"),
      session: new ActivityId("session"),
      turn: new ActivityId("turn"),
    };
    collect(first);
    collect(second);
    collect(direct);
    collect({ ...leaf, tool: "mcp" });
    collect({ ...second, seq: 2, phase: "completed" });
    collect({ ...first, seq: 3, phase: "failed" });
    collect(first);
    collect({ ...first, seq: 4, call: privateText });
    expect(received).toHaveLength(8);
    received.forEach(checkPublic);
    const [startA, startB, child, workflow, endB, endA, replay, invalid] = received;
    expect(new Set(received.map((e) => e.origin)).size).toBe(3);
    expect(received.map((e) => e.seq)).toEqual([0, 1, 0, 0, 2, 3, 0, 4]);
    expect(received.every((e) => e.occurredAtMs === stamp.occurredAtMs)).toBe(true);
    expect(replay).toEqual(startA);
    expect(startA?.call).not.toBe(startB?.call);
    expect(startA?.call).toBe(endA?.call);
    expect(startB?.call).toBe(endB?.call);
    expect(startA).toMatchObject({ subject: "tool", tool: "terminal", phase: "started" });
    expect(endA?.phase).toBe("failed");
    expect(endB?.phase).toBe("completed");
    expect(child).toMatchObject({ parent: startA?.agent, relation: "direct", phase: "assigned" });
    expect(workflow).toMatchObject({ parent: startA?.agent, relation: "workflow", tool: "mcp" });
    for (const key of ["profile", "session", "turn", "agent", "task", "attemptId", "call"]) {
      expect(startA?.[key]).toEqual(expect.any(String));
      expect(startA?.[key]).toBe(endA?.[key]);
      if (key !== "profile") expect(workflow?.[key]).not.toBe(startA?.[key]);
    }
    for (const key of ["run", "segment", "step"]) {
      expect(child).not.toHaveProperty(key);
      expect(workflow?.[key]).toEqual(expect.any(String));
    }
    expect(invalid).toMatchObject({
      subject: "observation",
      phase: "unavailable",
      reason: "invalid_activity",
    });
  });

  it("separa perfil, reinício de origem, nova tentativa e posição zero de posição ausente", () => {
    const original = projectActivity(leaf);
    expect(original.attempt).toBe(0);
    expect(projectActivity(first)).not.toHaveProperty("attempt");
    const retry = projectActivity({ ...leaf, attemptId: new ActivityId("attempt"), attempt: 1 });
    expect(retry.attemptId).not.toBe(original.attemptId);
    expect(retry.task).toBe(original.task);
    expect(retry.attempt).toBe(1);
    expect(projectActivity({ ...leaf, profile: new ActivityId("profile") }).profile).not.toBe(
      original.profile,
    );
    expect(projectActivity({ ...leaf, origin: new ActivityId("origin") }).origin).not.toBe(
      original.origin,
    );
    expect(projectActivity({ ...leaf, agent: null })).toMatchObject({
      agent: null,
      relation: "workflow",
    });
    const partial = projectActivity({ ...task, relation: "workflow", run: leaf.run });
    expect(partial.run).toBe(original.run);
    expect(partial).not.toHaveProperty("segment");
    expect(partial).not.toHaveProperty("step");
  });

  it("mantém fatos observados e não transforma uma proposta recusada em execução", () => {
    for (const phase of [
      "assigned",
      "queued",
      "admitted",
      "started",
      "waiting",
      "paused",
      "resumed",
      "steered",
      "completed",
      "cancelled",
      "failed",
    ]) {
      expect(projectActivity({ ...task, phase })).toMatchObject({
        subject: "task",
        phase,
        relation: "root",
      });
    }
    for (const waitingFor of ["child", "provider", "permission"]) {
      expect(projectActivity({ ...task, phase: "waiting", waitingFor })).toMatchObject({
        waitingFor,
      });
    }
    for (const phase of ["evaluating", "refused", "started", "completed", "cancelled", "failed"]) {
      expect(projectActivity({ ...first, phase })).toMatchObject({ subject: "tool", phase });
    }
    for (const phase of ["started", "waiting", "completed", "cancelled", "failed"]) {
      const event = projectActivity({ ...task, subject: "provider", call: first.call, phase });
      expect(event).toMatchObject({ subject: "provider", phase });
      expect(event.call).toEqual(expect.any(String));
      expect(event).not.toHaveProperty("tool");
    }
    for (const phase of ["gap", "unavailable"]) {
      expect(projectActivity({ ...stamp, subject: "observation", phase })).toMatchObject({
        subject: "observation",
        phase,
      });
    }
  });

  it("rejeita valores inválidos, vínculos incoerentes e identificadores livres sem eco", () => {
    for (const key of Object.keys(leaf)) {
      const event = projectActivity({ ...leaf, [key]: privateText });
      checkPublic(event);
      expect(event).toMatchObject({
        subject: "observation",
        phase: "unavailable",
      });
      expect(event.reason).toEqual(expect.any(String));
    }
    for (const input of [
      null,
      [],
      42,
      {},
      privateText,
      { ...leaf, seq: NaN },
      { ...leaf, seq: Number.MAX_SAFE_INTEGER + 1 },
      { ...leaf, occurredAtMs: -1 },
      { ...leaf, occurredAtMs: Infinity },
      { ...leaf, occurredAtMs: 0.1 },
      { ...leaf, attempt: -1 },
      { ...leaf, attempt: 0.2 },
      { ...leaf, attempt: null },
      { ...leaf, attempt: Infinity },
      { ...first, call: first.agent },
      { ...first, call: { kind: "call" } },
      { ...first, call: null },
      { ...task, phase: "refused" },
      { ...task, relation: "direct" },
      { ...task, relation: "workflow" },
      { ...task, parent: leaf.agent },
      { ...task, run: leaf.run },
      { ...task, step: leaf.step },
      { ...first, segment: leaf.segment },
      { ...task, agent: null },
      { ...task, phase: "waiting", waitingFor: privateText },
      { ...first, tool: "mcp_" + privateText },
      { ...first, tool: "__proto__" },
      { ...first, phase: "constructor" },
      { ...first, subject: "toString" },
    ]) {
      const event = projectActivity(input);
      checkPublic(event);
      expect(event).toMatchObject({
        subject: "observation",
        phase: "unavailable",
      });
      expect(event.reason).toEqual(expect.any(String));
    }
  });

  it("não percorre material livre nem executa callbacks ou acessores do produtor", () => {
    const trap = vi.fn(() => {
      throw new Error(privateText);
    });
    const extras = Object.freeze({
      ...first,
      tool: "mcp",
      name: "mcp_" + privateText,
      args: privateText.repeat(100_000),
      result: new Array<unknown>(1_000_000),
      content: { toJSON: trap },
      canDispatch: trap,
      dispatch: trap,
      accept: trap,
      onToolStart: trap,
      onToolComplete: trap,
      get message() {
        return trap();
      },
    });
    const event = projectActivity(extras);
    expect(event).toEqual(projectActivity({ ...first, tool: "mcp" }));
    checkPublic(event);
    for (const input of [
      {
        ...first,
        get phase() {
          return trap();
        },
      },
      new Proxy(first, { get: trap, getOwnPropertyDescriptor: trap, ownKeys: trap }),
      { ...first, call: new Proxy(first.call, { get: trap }) },
      { ...first, tool: privateText.repeat(100_000) },
      { ...first, phase: { toString: trap } },
    ]) {
      const failure = projectActivity(input);
      checkPublic(failure);
      expect(failure).toMatchObject({ phase: "unavailable" });
    }
    expect(trap).not.toHaveBeenCalled();
    expect(Object.isFrozen(first.call)).toBe(true);
    expect(Reflect.set(event, "phase", "completed")).toBe(false);
    expect(event.phase).toBe("started");
  });

  it("mantém os pacotes do gateway intactos e separa a observação da decisão", () => {
    const raw = {
      toolId: "tool_1",
      name: "mcp_" + privateText,
      argumentsJson: JSON.stringify({ cookie: privateText }),
      resultJson: JSON.stringify({ output: privateText }),
    };
    const start = buildToolStartPayload(raw);
    const complete = buildToolCompletePayload(raw);
    const handle = { ...first, tool: "mcp", phase: "evaluating" };
    const proposal = projectActivity({ ...handle, ...start, authorized: true, accepted: true });
    const refusal = projectActivity({
      ...handle,
      ...complete,
      seq: 1,
      phase: "refused",
      executed: true,
    });
    expect(proposal).toEqual(projectActivity(handle));
    expect(refusal).toEqual(projectActivity({ ...handle, seq: 1, phase: "refused" }));
    expect(refusal.call).toBe(proposal.call);
    expect(refusal.phase).toBe("refused");
    expect(start).toEqual({ tool_id: "tool_1", name: raw.name, args_text: raw.argumentsJson });
    expect(complete).toEqual({
      tool_id: "tool_1",
      name: raw.name,
      args: { cookie: privateText },
      result: raw.resultJson,
    });
    checkPublic(proposal);
    checkPublic(refusal);
  });

  it("descarta integralmente uma marca de origem inválida e preserva as demais", () => {
    const bad = {
      version: 1,
      subject: "observation",
      phase: "unavailable",
      reason: "invalid_stamp",
    };
    for (const input of [
      { ...stamp, origin: privateText },
      { ...stamp, occurredAtMs: 8_640_000_000_000_001 },
      { ...stamp, seq: -1 },
      Object.create(stamp) as unknown,
    ])
      expect(projectActivity(input)).toEqual(bad);
    const origin = projectActivity(task).origin;
    const valid = { origin, seq: 0, occurredAtMs: stamp.occurredAtMs };
    expect(projectActivity({ ...task, agent: privateText })).toEqual({
      ...bad,
      ...valid,
      reason: "invalid_scope",
    });
    expect(projectActivity({ ...task, phase: privateText })).toEqual({
      ...bad,
      ...valid,
      reason: "invalid_activity",
    });
    expect(projectActivity({ ...stamp, subject: "observation", phase: privateText })).toEqual({
      ...bad,
      ...valid,
      reason: "invalid_activity",
    });
    expect(projectActivity({ ...task, relation: "direct", parent: task.agent })).toEqual({
      ...bad,
      ...valid,
      reason: "invalid_scope",
    });
  });

  it("limita o maior evento a um conjunto plano e finito de campos", () => {
    const largest = projectActivity({
      ...leaf,
      seq: Number.MAX_SAFE_INTEGER,
      occurredAtMs: 8_640_000_000_000_000,
      attempt: Number.MAX_SAFE_INTEGER,
      phase: "waiting",
      waitingFor: "permission",
      tool: "spawn_session",
    });
    expect(largest).toMatchObject({ subject: "tool", phase: "waiting", waitingFor: "permission" });
    checkPublic(largest);
    expect(ACTIVITY_EVENT_BYTES).toBeLessThanOrEqual(1024);
  });
});
