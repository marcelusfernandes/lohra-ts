import { assert, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  ConversationError,
  ConversationRuntime,
  SqliteConversationRepository,
  type ModelRequest,
  type ModelTransport,
} from "../src/conversation/index.js";
import { SteerInterrupt } from "../src/conversation/interrupt-events.js";
import { chatProgress, trackChatAttempt } from "../src/conversation/types.js";
import { NonClosingTransport } from "../src/orchestration/non-closing-transport.js";
import { openStateDatabase, SessionRepository } from "../src/state/index.js";
import { RequestRepository } from "../src/server/request-repository.js";
import {
  emptyPartialStream,
  StreamAbortedError,
  type NormalizedResponse,
} from "../src/transports/index.js";
import type { PublicActivity } from "../src/watch/activity.js";
import { ActivityProducer } from "../src/watch/producer.js";

const secret = "privado_do_provedor";
const response: NormalizedResponse = {
  content: secret,
  reasoning: null,
  usage: {
    inputTokens: 13,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  },
  toolCalls: [],
  finishReason: "stop",
  providerData: null,
};

type Mode = "turno" | "reorientação" | "resumo";
interface Scenario {
  description: string;
  phase: "cancelled" | "completed" | "failed";
  reject?: (reason: unknown) => Error;
  noSignal?: boolean;
  external?: boolean;
}

const dom = () => new DOMException(secret, "AbortError");
const stream = () => new StreamAbortedError(emptyPartialStream);
const scenarios: Scenario[] = [
  { description: "AbortError nativo com nome herdado", phase: "cancelled", reject: dom },
  { description: "fluxo interrompido", phase: "cancelled", reject: stream },
  {
    description: "AbortError do cliente HTTP",
    phase: "cancelled",
    reject: () => Object.assign(new Error(secret), { name: "AbortError" }),
  },
  {
    description: "causa própria idêntica ao motivo",
    phase: "cancelled",
    reject: (cause) => new Error(secret, { cause }),
  },
  {
    description: "motivo lançado diretamente",
    phase: "cancelled",
    reject: (reason) => {
      if (!(reason instanceof Error)) throw new Error("motivo ausente");
      return reason;
    },
  },
  { description: "outra falha concorrente", phase: "failed", reject: () => new Error(secret) },
  {
    description: "motivo só com a mesma mensagem",
    phase: "failed",
    reject: () => new Error(secret, { cause: new Error(secret) }),
  },
  {
    description: "timeout nativo",
    phase: "failed",
    reject: () => new DOMException(secret, "TimeoutError"),
  },
  {
    description: "objeto comum imitando AbortError",
    phase: "failed",
    reject: () => ({ name: "AbortError", message: secret }),
  },
  {
    description: "timeout nativo com nome próprio forjado",
    phase: "failed",
    reject: () =>
      Object.defineProperty(new DOMException(secret, "TimeoutError"), "name", {
        value: "AbortError",
      }),
  },
  { description: "AbortError sem sinal disparado", phase: "failed", reject: dom, noSignal: true },
  { description: "fluxo sem sinal disparado", phase: "failed", reject: stream, noSignal: true },
  {
    description: "imitação do nome StreamAbortedError",
    phase: "failed",
    reject: () => Object.assign(new Error(secret), { name: "StreamAbortedError" }),
  },
  {
    description: "imitação do protótipo StreamAbortedError",
    phase: "failed",
    reject: () => {
      const fake = Object.assign(new Error(secret), { partial: emptyPartialStream });
      Object.setPrototypeOf(fake, StreamAbortedError.prototype);
      return fake;
    },
  },
  { description: "conclusão tardia", phase: "completed" },
];

async function run(mode: Mode, scenario: Scenario, watch: boolean) {
  const history = Array.from({ length: 20 }, () =>
    ["user", "assistant"].map((role) => ({ role, content: "d".repeat(1000) })),
  ).flat();
  const repository = Object.assign(new RequestRepository(mode === "resumo" ? history : []), {
    acquireCompressionLock: () => true,
    releaseCompressionLock: vi.fn(() => true),
    compactHistory: vi.fn(() => ({ summarizedCount: 36, keptCount: 4 })),
  });
  const delivery = vi.spyOn(repository, "commitTurn");
  const usage = vi.spyOn(repository, "commitUsage");
  const events: PublicActivity[] = [];
  const producer = new ActivityProducer({
    now: () => 9001,
    publish: (event) => events.push(event),
  });
  const controller = new AbortController();
  const requests: Omit<ModelRequest, "signal">[] = [];
  let interrupt!: () => void;
  let raised: Error | undefined;
  const runtime = new ConversationRuntime({
    repository,
    transport: {
      close: () => undefined,
      async complete({ signal, ...request }) {
        requests.push(request);
        if (requests.length > 1) return response;
        await Promise.resolve();
        if (!scenario.noSignal) {
          if (mode === "reorientação") interrupt();
          if (mode !== "reorientação" || scenario.external) controller.abort(new Error(secret));
        }
        if (!scenario.reject) return response;
        raised = scenario.reject(signal.reason);
        throw raised;
      },
    },
    clock: () => 9001,
    idSource: () => secret,
    promptSnapshot: () => secret,
    environment: mode === "resumo" ? { LOHRA_CONTEXT_WINDOW: "2000" } : {},
    minKeepMessages: 2,
    ...(watch && { activity: { producer } }),
  });
  const result = await runtime
    .runTurn({
      input: secret,
      model: secret,
      provider: secret,
      cwd: secret,
      signal: controller.signal,
      interruptSource: {
        arm(f) {
          interrupt = f;
          return () => {};
        },
      },
    })
    .catch((error: unknown) => {
      if (!(error instanceof ConversationError)) throw error;
      return {
        name: error.name,
        code: error.code,
        original: error.cause === raised,
        apiCalls: error.apiCalls,
        partialCalls: "partialCalls" in error ? error.partialCalls : undefined,
        usageTotal: "usageTotal" in error ? error.usageTotal : undefined,
        partialUsage: "partialUsage" in error ? error.partialUsage : undefined,
        measuredUsage: "measuredUsage" in error ? error.measuredUsage : undefined,
      };
    });
  await Promise.resolve();
  expect(producer.failure).toBeUndefined();
  expect(JSON.stringify(events)).not.toContain(secret);
  return {
    events,
    turn: {
      requests,
      result,
      delivery: delivery.mock.calls,
      usage: usage.mock.calls,
      rewrites: repository.compactHistory.mock.calls.length,
      releases: repository.releaseCompressionLock.mock.calls.length,
    },
  };
}

async function compare(mode: Mode, scenario: Scenario) {
  const baseline = await run(mode, scenario, false);
  const { turn, events } = await run(mode, scenario, true);
  expect(baseline.events).toEqual([]);
  expect(turn).toEqual(baseline.turn);
  const calls = events.filter((event) => event.subject === "provider");
  const resume =
    mode === "reorientação" && scenario.reject && !scenario.noSignal && !scenario.external;
  expect(calls.map((event) => event.phase)).toEqual([
    "started",
    "waiting",
    ...(scenario.noSignal ? [] : ["cancel_requested"]),
    scenario.phase,
    ...(resume ? ["started", "waiting", "completed"] : []),
  ]);
  expect(new Set(calls.map((event) => event.call)).size).toBe(turn.requests.length);
  if (resume) {
    expect(turn.result).toMatchObject({ apiCalls: 2, partialCalls: 1 });
    expect(turn.delivery).toHaveLength(1);
    expect(turn.requests).toHaveLength(2);
  }
  if (mode === "resumo" && scenario.reject) {
    expect(turn.result).toMatchObject({
      name: "CompactionFailedError",
      apiCalls: 0,
      original: true,
    });
    expect(turn).toMatchObject({ rewrites: 0, releases: 1, delivery: [] });
  }
  return turn;
}

describe.each(["turno", "reorientação", "resumo"] as const)(
  "desfecho do modelo durante %s (#1317)",
  (mode) => {
    it.each(scenarios)("$description", async (scenario) => {
      await compare(mode, scenario);
    });
  },
);

it("preserva a precedência do cancelamento externo sobre a reorientação", async () => {
  const { result, delivery } = await compare("reorientação", {
    description: "sinais simultâneos",
    phase: "cancelled",
    reject: dom,
    external: true,
  });
  expect(result).toMatchObject({
    name: "ConversationCancelledError",
    apiCalls: 1,
    partialCalls: 0,
  });
  expect(delivery).toEqual([]);
});

it("não aciona getters ou armadilhas ao interpretar a falha do resumo", async () => {
  const trap = vi.fn(() => {
    throw new Error("a observação acessou o erro");
  });
  const shadow = (error: Error) =>
    Object.defineProperties(error, { name: { get: trap }, cause: { get: trap } });
  await compare("resumo", {
    description: "getter próprio",
    phase: "failed",
    reject: () => shadow(new Error(secret)),
  });
  await compare("resumo", {
    description: "nome nativo encoberto",
    phase: "cancelled",
    reject: () => shadow(dom()),
  });
  await compare("resumo", {
    description: "proxy",
    phase: "failed",
    reject: () =>
      new Proxy(new Error(secret), {
        get: trap,
        getOwnPropertyDescriptor: trap,
        getPrototypeOf: trap,
      }),
  });
  expect(trap).not.toHaveBeenCalled();
});
it.each([
  { submitted: undefined, steering: true, incomplete: true },
  { submitted: false, steering: true, incomplete: false },
  { submitted: true, steering: true, incomplete: true },
  { submitted: false, steering: false, incomplete: true },
])(
  "classifica a lacuna após rejeição com envio=$submitted e reorientação=$steering",
  async ({ submitted, steering, incomplete }) => {
    const reason = steering ? new SteerInterrupt() : new Error("veto");

    const request = {
      system: "",
      messages: [],
      model: "m",
      maxTokens: null,
      temperature: null,
      effort: null,
      tools: [],
      signal: steering ? AbortSignal.abort(reason) : new AbortController().signal,
    } satisfies ModelRequest;
    const attempt = trackChatAttempt(request);
    if (submitted !== undefined) attempt.submitted = submitted;
    const transport = new NonClosingTransport({
      complete: () => Promise.reject(reason),
      close: () => {},
    });
    const rejected = transport.complete(request);
    await expect(rejected).rejects.toBe(reason);
    expect(transport.usageIncomplete).toBe(incomplete);
  },
);

it("conserva a lacuna do resumo quando a solicitação seguinte é reorientada na fila", async () => {
  const db = openStateDatabase(":memory:", { journalMode: (_, mode) => mode });
  onTestFinished(() => {
    db.close();
  });
  const sessions = new SessionRepository(db.database, () => 1000, db.ftsEnabled);
  sessions.createSession({ id: "compaction", source: "gateway", model: "m", cwd: "/tmp" });
  sessions.recordMessages(
    "compaction",
    Array.from({ length: 36 }, (_item, index) => ({
      role: index % 2 ? "assistant" : "user",
      content: "d".repeat(1000),
    })),
  );
  let interrupt!: () => void;
  const emptySummary: NormalizedResponse = {
    ...response,
    content: "resumo curto",
    usage: null,
  };
  const complete = vi
    .fn<ModelTransport["complete"]>()
    .mockResolvedValueOnce(emptySummary)
    .mockImplementationOnce((request) => {
      const attempt = request[chatProgress];
      assert.isDefined(attempt);
      attempt.submitted = false;
      interrupt();
      const reason: unknown = request.signal.reason;
      assert.instanceOf(reason, SteerInterrupt);
      return Promise.reject(reason);
    })
    .mockResolvedValueOnce(response);
  const transport = new NonClosingTransport({ complete, close: () => {} });
  const runtime = new ConversationRuntime({
    transport,
    repository: new SqliteConversationRepository(sessions),
    promptSnapshot: () => "sys",
    idSource: () => "unused",
    clock: () => 1000,
    environment: { LOHRA_CONTEXT_WINDOW: "2000" },
    minKeepMessages: 2,
  });
  const result = await runtime.runTurn({
    input: "pedido",
    model: "m",
    provider: "openai",
    cwd: "/tmp",
    sessionId: "compaction",
    interruptSource: {
      arm(abort) {
        interrupt = abort;
        return () => {};
      },
    },
  });
  expect(complete).toHaveBeenCalledTimes(3);
  expect(result.compaction?.summarizedCount).toBeGreaterThan(0);
  expect(result).toMatchObject({
    apiCalls: 2,
    usageTotal: { ...response.usage, incomplete: true },
  });
  expect(transport.usageIncomplete).toBe(true);
});
