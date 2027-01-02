import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, expect, it, onTestFinished, vi } from "vitest";

import { ClientPool } from "../src/agent/client-pool.js";
import {
  ChatCompletionsModel,
  ConversationCancelledError,
  ConversationRuntime,
  ConversationTurnFailedError,
  MaxIterationsError,
  SqliteConversationRepository,
  type ModelTransport,
} from "../src/conversation/index.js";
import type { ConversationRuntimeEvent } from "../src/conversation/types.js";
import { createChildRunner } from "../src/orchestration/child-runner.js";
import { getProviderProfile } from "../src/providers/index.js";
import { CapacityRepository, type CapacityTicket } from "../src/state/capacity-repository.js";
import { openStateDatabase, SessionRepository } from "../src/state/index.js";
import {
  ChatCompletionsClient,
  ChatCompletionsTransport,
  StreamAbortedError,
  type ChatHttpPort,
  type ChatHttpRequest,
} from "../src/transports/index.js";
import { ActivityId, type PublicActivity } from "../src/watch/activity.js";
import { ActivityProducer } from "../src/watch/producer.js";
import { Budget } from "../src/workflow/budget.js";

const privateOrigin = "origem-local-privada";
const model = "gpt-4o-mini";
const session = "turn";
const earlierUsage = { inputTokens: 7, outputTokens: 2 };
const finalUsage = { inputTokens: 12, outputTokens: 4 };
const noUsage = { inputTokens: 0, outputTokens: 0, apiCallCount: 0, actualCostUsd: null };
const partial = new StreamAbortedError({
  text: "trecho parcial",
  reasoningChars: 0,
  toolArgumentChars: 0,
  usage: null,
});

interface Scenario {
  readonly action: "cancel" | "steer" | "both" | "veto";
  readonly at: "queue" | "post" | "unknown";
  readonly earlier?: boolean;
  readonly streaming?: boolean;
  readonly maxIterations?: number;
  readonly finalReason?: "pause" | "tool_calls";
}

function reply(
  streaming: boolean,
  earlier: boolean,
  finalReason?: Scenario["finalReason"],
  measured = true,
) {
  const reason = earlier ? "tool_calls" : (finalReason ?? "stop");
  const message =
    reason === "tool_calls"
      ? { tool_calls: [{ index: 0, id: "read", function: { name: "read_file", arguments: "{}" } }] }
      : { content: "confirmado" };
  const usage = earlier ? earlierUsage : finalUsage;
  const json = JSON.stringify({
    choices: [
      {
        [streaming ? "delta" : "message"]: message,
        finish_reason: reason,
      },
    ],
    ...(measured && {
      usage: { prompt_tokens: usage.inputTokens, completion_tokens: usage.outputTokens },
    }),
  });
  return {
    status: 200,
    headers: new Headers(),
    body: Buffer.from(streaming ? "data: " + json + "\n\n" : json),
  };
}

async function run(scenario: Scenario, watch: boolean) {
  const home = mkdtempSync(join(tmpdir(), "lohra-1369-"));
  const path = join(home, "estado.sqlite");
  const db = openStateDatabase(path);
  const observer = openStateDatabase(path);
  onTestFinished(() => {
    observer.close();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  const sessions = new SessionRepository(db.database, () => 1000, db.ftsEnabled);
  const repository = new SqliteConversationRepository(sessions);
  const persisted = new SessionRepository(observer.database, () => 1000, observer.ftsEnabled);
  const capacity = new CapacityRepository(db.database, 1);
  const otherOwner = new CapacityRepository(observer.database, 1);
  const phases = () =>
    observer.database
      .prepare("SELECT phase FROM capacity_operations ORDER BY generation")
      .pluck()
      .all();
  const queueAt = scenario.earlier ? 1 : 0;
  const local = new AbortController();
  const reason = new Error("sinal externo");
  const events: PublicActivity[] = [];
  const runtimeEvents: ConversationRuntimeEvent[] = [];
  const producer = new ActivityProducer({
    now: () => 1000,
    publish: (event) => events.push(event),
  });
  const budget: number[] = [];
  const streaming = scenario.streaming ?? true;
  let blocker: CapacityTicket | undefined;
  let interrupt!: () => void;
  let triggered = false;
  let allowed = true;
  let queued: unknown[] = [];
  const trigger = () => {
    triggered = true;
    if (scenario.action === "steer" || scenario.action === "both") interrupt();
    if (scenario.action === "cancel" || scenario.action === "both") local.abort(reason);
    if (scenario.action === "veto") allowed = false;
  };
  const releaseOtherOwner = () => {
    if (blocker === undefined) return;
    // A espera recusada saiu da fila, mas deixou a vaga do titular intacta.
    expect(phases()).toEqual(["active"]);
    expect(otherOwner.complete(blocker)).toBe(true);
    blocker = undefined;
  };
  const posts: ChatHttpRequest[] = [];
  const post: ChatHttpPort["post"] = (request) => {
    posts.push(request);
    expect(Object.getOwnPropertySymbols(request)).toEqual([]);
    expect(Object.keys(request).sort()).toEqual([
      "body",
      "headers",
      "maxBytes",
      "signal",
      "timeoutMs",
      "url",
    ]);
    expect(request.body).not.toMatch(/chatProgress|submitted|canStart|origem-local-privada/u);
    if (scenario.at === "post" && !triggered && posts.length === queueAt + 1) {
      expect(phases()).toEqual(["active"]);
      trigger();
      expect(request.signal?.aborted).toBe(true);
      return Promise.reject(partial);
    }
    return Promise.resolve(
      reply(streaming, scenario.earlier === true && posts.length === 1, scenario.finalReason),
    );
  };
  const client = new ChatCompletionsClient({
    apiKey: "teste",
    baseUrl: "http://fixture.invalid/v1",
    maxRetries: 0,
    capacity: {
      repo: capacity,
      origin: privateOrigin,
      wait: { attempts: 5, intervalMs: 1 },
      canStart() {
        if (blocker !== undefined && !triggered && phases().includes("queued")) {
          queued = phases();
          trigger();
        }
        return allowed;
      },
    },
    http: { post },
    transport: new ChatCompletionsTransport(),
  });
  const transport: ModelTransport =
    scenario.at === "unknown"
      ? {
          complete: (request) => {
            trigger();
            expect(request.signal.aborted).toBe(true);
            return Promise.reject(partial);
          },
          close: () => client.close(),
        }
      : new ChatCompletionsModel(client, streaming);
  let injected = false;
  const tool = vi.fn(() => Promise.resolve({ role: "tool", content: "fonte" }));
  const runtime = new ConversationRuntime({
    transport,
    repository,
    idSource: () => session,
    promptSnapshot: () => "sys",
    clock: () => 1000,
    maxIterations: scenario.maxIterations ?? 4,
    beforeRequest(calls) {
      budget.push(calls);
      if (blocker !== undefined) releaseOtherOwner();
      if (scenario.at === "queue" && !triggered && budget.length === queueAt + 1) {
        blocker = otherOwner.enqueue({ id: "ocupada", origin: "outro-titular", kind: "tool" });
        expect(otherOwner.reserve(blocker)).toBe(true);
        expect(otherOwner.start(blocker)).toBe(true);
      }
    },
    toolDispatcher: { dispatch: tool },
    eventSink: (event) => runtimeEvents.push(event),
    ...(watch && { activity: { producer } }),
  });
  const result = await runtime
    .runTurn({
      input: "pedido",
      model,
      provider: "openai",
      cwd: home,
      signal: local.signal,
      drainMessages() {
        if (!triggered || injected || scenario.action !== "steer") return [];
        injected = true;
        return [{ role: "user", content: "orientação nova" }];
      },
      interruptSource: {
        arm(abort) {
          interrupt = abort;
          return () => {};
        },
      },
    })
    .catch((error: unknown) => {
      if (
        error instanceof ConversationCancelledError ||
        error instanceof ConversationTurnFailedError ||
        error instanceof MaxIterationsError
      )
        return error;
      throw error;
    });

  releaseOtherOwner();
  expect(phases()).toEqual([]);
  expect(producer.failure).toBeUndefined();
  expect(JSON.stringify(events)).not.toContain(privateOrigin);
  expect(tool).toHaveBeenCalledTimes(
    (scenario.earlier ? 1 : 0) + (scenario.finalReason === "tool_calls" ? 1 : 0),
  );
  const lastPost = posts.at(-1);
  if (
    scenario.action === "steer" &&
    lastPost &&
    posts.length > queueAt + Number(scenario.at === "post")
  )
    expect(lastPost.body).toContain("orientação nova");
  if (scenario.at === "queue") expect(queued).toEqual(["active", "queued"]);
  const { apiCalls } = result;
  const snapshot =
    result instanceof ConversationCancelledError
      ? {
          apiCalls,
          code: result.code,
          external: result.cause === reason,
          partialCalls: result.partialCalls,
          partialUsage: result.partialUsage,
          usage: result.measuredUsage,
        }
      : result instanceof ConversationTurnFailedError
        ? {
            apiCalls,
            code: result.code,
            partialCalls: result.partialCalls,
            usage: result.usageTotal,
          }
        : result instanceof MaxIterationsError
          ? { apiCalls, code: result.code, partialCalls: result.partialCalls, usage: result.usage }
          : {
              apiCalls,
              partialCalls: result.partialCalls,
              usage: result.usageTotal,
              cost: result.cost,
            };
  return {
    events,
    runtime: runtimeEvents.map(({ type }) => type),
    result: snapshot,
    budget,
    portCalls: posts.length,
    usage: persisted.usage(session),
    roles: persisted.loadMessages(session).map(({ role }) => role),
  };
}

const hasCost = (value: unknown) => {
  assert.isNumber(value);
  expect(value).toBeGreaterThan(0);
};

describe.each([false, true])("interrupção na admissão Chat Completions com Watch=%s", (watch) => {
  it.each([false, true])("cancela sem envio (stream=%s) e sem custo", async (streaming) => {
    const { result, usage, portCalls, roles } = await run(
      { action: "cancel", at: "queue", streaming },
      watch,
    );
    expect({ portCalls, roles }).toEqual({ portCalls: 0, roles: [] });
    expect(result).toEqual({
      code: "CONVERSATION_CANCELLED",
      apiCalls: 0,
      partialCalls: 0,
      external: true,
      partialUsage: null,
      usage: null,
    });
    expect(usage).toMatchObject(noUsage);
  });

  it.each([false, true])("reorienta sem cobrar a espera (medição anterior=%s)", async (earlier) => {
    const { result, usage, portCalls, budget, roles } = await run(
      { action: "steer", at: "queue", earlier },
      watch,
    );
    const total = earlier ? { inputTokens: 19, outputTokens: 6 } : finalUsage;
    const sent = earlier ? 2 : 1;
    expect(portCalls).toBe(sent);
    expect(result).toMatchObject({ apiCalls: sent, partialCalls: undefined, usage: total });
    expect(result.usage).not.toHaveProperty("incomplete");
    expect(usage).toMatchObject({ ...total, apiCallCount: sent });
    hasCost(usage?.actualCostUsd);
    expect(budget).toEqual(earlier ? [0, 1, 1] : [0, 0]);
    expect(roles).toEqual(
      earlier ? ["user", "assistant", "tool", "user", "assistant"] : ["user", "user", "assistant"],
    );
  });

  it("mantém a medição anterior e a precedência do cancelamento externo", async () => {
    const { result, usage, portCalls, roles } = await run(
      { action: "both", at: "queue", earlier: true },
      watch,
    );
    expect({ portCalls, roles }).toEqual({ portCalls: 1, roles: [] });
    expect(result).toMatchObject({
      code: "CONVERSATION_CANCELLED",
      external: true,
      apiCalls: 1,
      partialCalls: 0,
      partialUsage: null,
      usage: earlierUsage,
    });
    expect(usage).toMatchObject({ ...earlierUsage, apiCallCount: 1 });
    hasCost(usage?.actualCostUsd);
  });

  it("preserva o teto de iterações mesmo sem consumo na espera", async () => {
    const { result, portCalls, usage, roles, budget } = await run(
      { action: "steer", at: "queue", maxIterations: 1 },
      watch,
    );
    expect({ portCalls, roles, budget }).toEqual({ portCalls: 0, roles: [], budget: [0] });
    expect(result).toEqual({ code: "MAX_ITERATIONS", apiCalls: 0, partialCalls: 0, usage: null });
    expect(usage).toMatchObject(noUsage);
  });

  it.each(["pause", "tool_calls"] as const)(
    "mantém a contagem real quando %s atinge o teto depois de uma espera interrompida",
    async (finalReason) => {
      const { result, portCalls, usage, roles } = await run(
        { action: "steer", at: "queue", maxIterations: 2, finalReason },
        watch,
      );
      expect({ portCalls, roles }).toEqual({ portCalls: 1, roles: [] });
      expect(result).toMatchObject({
        code: "MAX_ITERATIONS",
        apiCalls: 1,
        partialCalls: 0,
        usage: finalUsage,
      });
      expect(usage).toMatchObject({ ...finalUsage, apiCallCount: 1 });
    },
  );

  it.each(["cancel", "both"] as const)("preserva parcial em voo para %s", async (action) => {
    const { result, portCalls, roles } = await run({ action, at: "post" }, watch);
    expect({ portCalls, roles }).toEqual({ portCalls: 1, roles: [] });
    expect(result).toMatchObject({
      code: "CONVERSATION_CANCELLED",
      external: true,
      apiCalls: 1,
      partialCalls: 0,
      partialUsage: { inputTokens: 11, outputTokens: 5 },
      usage: null,
    });
  });

  it("preserva parcial e nova resposta na reorientação em voo", async () => {
    const { result, usage, portCalls, budget, roles } = await run(
      { action: "steer", at: "post" },
      watch,
    );
    expect({ portCalls, roles, budget }).toEqual({
      portCalls: 2,
      roles: ["user", "user", "assistant"],
      budget: [0, 1],
    });
    expect(result).toMatchObject({ apiCalls: 2, partialCalls: 1, usage: { outputTokens: 9 } });
    expect(result.usage?.inputTokens).toBeGreaterThan(finalUsage.inputTokens);
    expect(usage).toMatchObject({ apiCallCount: 2, outputTokens: 9 });
  });

  it("mantém o veto sem cancelamento e a medição anterior", async () => {
    const { result, usage, portCalls, roles } = await run(
      { action: "veto", at: "queue", earlier: true },
      watch,
    );
    expect({ portCalls, roles }).toEqual({ portCalls: 1, roles: [] });
    expect(result).toMatchObject({
      code: "MODEL_CALL_FAILED",
      apiCalls: 1,
      partialCalls: 0,
      usage: earlierUsage,
    });
    expect(usage).toMatchObject({ ...earlierUsage, apiCallCount: 1 });
  });

  it("preserva a informação parcial quando o adaptador não atesta a tentativa", async () => {
    const { result, portCalls } = await run({ action: "cancel", at: "unknown" }, watch);
    expect(portCalls).toBe(0);
    expect(result).toMatchObject({
      code: "CONVERSATION_CANCELLED",
      apiCalls: 1,
      partialUsage: { inputTokens: 11, outputTokens: 5 },
    });
  });
});

it("observa espera e interrupção do mesmo pedido, independentemente da contagem HTTP", async () => {
  const scenario = { action: "steer", at: "queue" } as const;
  const { events: offline, ...baseline } = await run(scenario, false);
  const { events, ...monitored } = await run(scenario, true);
  expect(offline).toEqual([]);
  expect(monitored).toEqual(baseline);
  expect(monitored.runtime).toEqual([
    "turn.started",
    "model.request.started",
    "model.request.interrupted",
    "model.request.started",
    "model.request.completed",
    "turn.completed",
  ]);
  const calls = events.filter(({ subject }) => subject === "provider");
  expect(calls.map(({ phase }) => phase)).toEqual([
    "started",
    "waiting",
    "cancel_requested",
    "cancelled",
    "started",
    "waiting",
    "completed",
  ]);
  expect(new Set(calls.slice(0, 4).map(({ call }) => call)).size).toBe(1);
  expect(new Set(calls.map(({ call }) => call)).size).toBe(2);
  expect(monitored.portCalls).toBe(1);
});

interface ChildScenario {
  readonly watch: boolean;
  readonly steer: boolean;
  readonly measured: boolean;
  readonly earlierGap?: true;
  readonly inFlight?: true;
}

async function runChild({ watch, steer, measured, earlierGap, inFlight }: ChildScenario) {
  const db = openStateDatabase(":memory:", { journalMode: (_, mode) => mode });
  const sessions = new SessionRepository(db.database, () => 1000, db.ftsEnabled);
  sessions.createSession({ id: session, source: "gateway" });
  const repo = new CapacityRepository(db.database, 1);
  const holder = new CapacityRepository(db.database, 1);
  const phases = () =>
    db.database.prepare("SELECT phase FROM capacity_operations ORDER BY generation").pluck().all();
  let seat: CapacityTicket | undefined;
  const release = () => {
    assert.isDefined(seat);
    expect(phases()).toContain("active");
    expect(holder.complete(seat)).toBe(true);
  };
  const requests: ChatHttpRequest[] = [];
  const providerEvents: PublicActivity[] = [];
  const producer = new ActivityProducer({
    now: () => 1000,
    publish: (event) => providerEvents.push(event),
  });
  let interrupt!: () => void;
  let queued = false;
  let steered = false;
  let injected = false;
  const prior = earlierGap ? 1 : 0;
  const client = new ChatCompletionsClient({
    apiKey: "fixture",
    baseUrl: "http://fixture.invalid/v1",
    transport: new ChatCompletionsTransport(),
    maxRetries: 0,
    capacity: {
      repo,
      origin: privateOrigin,
      wait: { attempts: 8, intervalMs: 1 },
      canStart() {
        if (inFlight || queued || requests.length !== prior) return true;
        if (seat === undefined) {
          seat = holder.enqueue({ id: "ocupada", origin: "titular", kind: "tool" });
          expect(holder.reserve(seat)).toBe(true);
          expect(holder.start(seat)).toBe(true);
        } else if (phases().includes("queued")) {
          queued = true;
          expect(phases()).toEqual(["active", "queued"]);
          if (steer) {
            steered = true;
            interrupt();
          } else release();
        }
        return true;
      },
    },
    http: {
      post(request) {
        expect(Object.getOwnPropertySymbols(request)).toEqual([]);
        expect(request.body).not.toContain(privateOrigin);
        requests.push(request);
        if (inFlight && requests.length === 1) {
          steered = true;
          interrupt();
          expect(request.signal?.aborted).toBe(true);
          return Promise.reject(partial);
        }
        if (earlierGap && requests.length === 1)
          return Promise.resolve(reply(true, false, "pause", false));
        return Promise.resolve(reply(true, false, undefined, measured));
      },
    },
  });
  onTestFinished(async () => {
    await client.close();
    db.close();
  });
  const profile = getProviderProfile("openai");
  assert.isNotNull(profile);
  const runLeaf = createChildRunner({
    sessions,
    parentSessionId: session,
    clientPool: new ClientPool(profile, client, { home: "/tmp", environment: {} }),
    baseDispatch: () => Promise.reject(new Error("a folha não usa ferramentas")),
    parentToolDefinitions: [],
    defaultModel: model,
    cwd: "/tmp",
    idSource: () => "unused",
    clock: () => 1000,
    childMaxIterations: 4,
  });
  const result = await runLeaf(
    "filho",
    { prompt: "some o mês" },
    "sys",
    () => {
      if (!steered || injected) return [];
      injected = true;
      if (!inFlight) {
        // A tentativa retirada deixou intacta a vaga do titular.
        expect(phases()).toEqual(["active"]);
        release();
      }
      return [{ role: "user", content: "apenas janeiro" }];
    },
    new AbortController().signal,
    {
      arm(abort) {
        interrupt = abort;
        return () => {};
      },
    },
    watch
      ? {
          producer,
          context: {
            relation: "direct",
            profile: new ActivityId("profile"),
            parent: new ActivityId("agent"),
            session: new ActivityId("session"),
            agent: new ActivityId("agent"),
            task: new ActivityId("task"),
            turn: new ActivityId("turn"),
            attemptId: new ActivityId("attempt"),
            attempt: 0,
          },
        }
      : undefined,
  );
  expect(phases()).toEqual([]);
  expect(queued).toBe(!inFlight);
  expect(injected).toBe(steer);
  expect(requests.at(-1)?.body.includes("apenas janeiro")).toBe(steer);
  expect(producer.failure).toBeUndefined();
  expect(JSON.stringify(providerEvents)).not.toContain(privateOrigin);
  const budget = new Budget({ tokenBudget: 20 });
  budget.chargeTokens(result.tokensIn, result.tokensOut, result.usageUncertain);
  return {
    result,
    usage: sessions.usage("filho"),
    posts: requests.length,
    remaining: budget.tokensRemaining,
    affordable: budget.affordableLeaves(true),
    events: providerEvents
      .filter(({ subject }) => subject === "provider")
      .map(({ phase }) => phase),
  };
}

describe.each([false, true])("medição do agente filho com Watch=%s", (watch) => {
  it.each([false, true])("conta uma medição completa quando reorientar=%s", async (steer) => {
    const { result, usage, posts, remaining, affordable, events } = await runChild({
      watch,
      steer,
      measured: true,
    });
    expect(result).toMatchObject({
      status: "complete",
      tokensIn: 12,
      tokensOut: 4,
      usageUncertain: false,
    });
    expect(result).not.toHaveProperty("partial");
    expect(usage).toMatchObject({ apiCallCount: 1, inputTokens: 12, outputTokens: 4 });
    expect({ posts, remaining, affordable }).toEqual({ posts: 1, remaining: 4, affordable: 0 });
    expect(events).toEqual(
      watch
        ? [
            "started",
            "waiting",
            ...(steer ? ["cancel_requested", "cancelled", "started", "waiting"] : []),
            "completed",
          ]
        : [],
    );
  });

  it.each([false, true])(
    "mantém resposta sem uso como incerta quando reorientar=%s",
    async (steer) => {
      const { result, usage, posts, remaining, affordable } = await runChild({
        watch,
        steer,
        measured: false,
      });
      expect(result).toMatchObject({
        status: "complete",
        tokensIn: 0,
        tokensOut: 0,
        usageUncertain: true,
      });
      expect(usage).toMatchObject(noUsage);
      expect({ posts, remaining, affordable }).toEqual({
        posts: 1,
        remaining: 20,
        affordable: null,
      });
    },
  );

  it("conserva uma lacuna anterior a uma espera reorientada", async () => {
    const { result, usage, posts, remaining, affordable } = await runChild({
      watch,
      steer: true,
      measured: true,
      earlierGap: true,
    });
    expect(result).toMatchObject({
      status: "complete",
      tokensIn: 12,
      tokensOut: 4,
      usageUncertain: true,
    });
    expect(usage).toMatchObject({ apiCallCount: 2, inputTokens: 12, outputTokens: 4 });
    expect({ posts, remaining, affordable }).toEqual({ posts: 2, remaining: 4, affordable: null });
  });

  it("mantém estimativa parcial na reorientação após o envio", async () => {
    const { result, usage, posts, affordable } = await runChild({
      watch,
      steer: true,
      measured: true,
      inFlight: true,
    });
    expect(result).toMatchObject({
      status: "complete",
      partial: true,
      usageUncertain: true,
      tokensOut: 9,
    });
    expect(result.tokensIn).toBeGreaterThan(12);
    expect(usage).toMatchObject({ apiCallCount: 2, inputTokens: result.tokensIn, outputTokens: 9 });
    expect({ posts, affordable }).toEqual({ posts: 2, affordable: null });
  });
});
