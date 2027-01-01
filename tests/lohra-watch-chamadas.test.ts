import { ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  ConversationRuntime,
  type ConversationRuntimeOptions,
  type ModelRequest,
  type ModelTransport,
} from "../src/conversation/index.js";
import { prepareChatTerminal } from "../src/commands/chat-tools.js";
import { registerServerTools } from "../src/mcp/tools.js";
import { RequestRepository } from "../src/server/request-repository.js";
import { createBuiltinRegistry } from "../src/tools/builtins.js";
import { RegistryToolDispatcher } from "../src/tools/dispatch.js";
import { toolError } from "../src/tools/envelope.js";
import {
  emptyPartialStream,
  StreamAbortedError,
  type NormalizedResponse,
  type ToolCall,
} from "../src/transports/index.js";
import { ActivityId, type PublicActivity } from "../src/watch/activity.js";
import { ActivityProducer, type ActivityProducerOptions } from "../src/watch/producer.js";

vi.mock("node:child_process", { spy: true });
vi.mock("node:os", { spy: true });

const secret = "canario_privado";
const turn = { input: secret, model: secret, provider: secret, cwd: secret };
const usage = {
  inputTokens: 12,
  outputTokens: 3,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
};

function proposal(name: string, args: object = {}): ToolCall {
  return {
    id: secret,
    name,
    arguments: JSON.stringify({ ...args, private: secret }),
    providerData: null,
  };
}

function answer(...toolCalls: ToolCall[]): NormalizedResponse {
  return {
    content: secret,
    reasoning: secret,
    usage,
    toolCalls,
    finishReason: toolCalls.length ? "tool_calls" : "stop",
    providerData: null,
  };
}

function runtime(
  complete: ModelTransport["complete"],
  options: Partial<ConversationRuntimeOptions>,
) {
  return new ConversationRuntime({
    transport: { complete, close: () => undefined },
    idSource: () => secret,
    clock: () => 9001,
    repository: new RequestRepository([]),
    promptSnapshot: () => secret,
    environment: {},
    ...options,
  });
}

function observer(options?: Partial<ActivityProducerOptions>) {
  const events: PublicActivity[] = [];
  const producer = new ActivityProducer({
    now: () => 9001,
    publish: (event) => events.push(event),
    ...options,
  });
  const by = (subject: "provider" | "tool") => events.filter((e) => e.subject === subject);
  return {
    activity: { producer },
    events,
    tools: () => by("tool"),
    provider: () => by("provider"),
  };
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, wait };
}

function parallel(activity?: ConversationRuntimeOptions["activity"]) {
  const registry = createBuiltinRegistry();
  const a = gate(),
    b = gate(),
    model = gate();
  const effects: unknown[] = [];
  const [name] = registerServerTools(registry, secret, [{ name: "terminal" }], async (_, args) => {
    effects.push(args.slot);
    await (args.slot === "A" ? a : b).wait;
    return {
      content: [{ type: "text", text: secret + String(args.slot) }],
      isError: args.slot === "A",
    };
  });
  if (!name) throw new Error("MCP ausente");
  const requests: Omit<ModelRequest, "signal">[] = [];
  const repository = new RequestRepository([]);
  const delivery = vi.spyOn(repository, "commitTurn");
  const run = runtime(
    async ({ signal: _signal, ...request }) => {
      requests.push(request);
      if (requests.length > 1) return answer();
      await model.wait;
      return answer(proposal(name, { slot: "A" }), proposal(name, { slot: "B" }));
    },
    {
      repository,
      ...(activity && { activity }),
      toolDispatcher: new RegistryToolDispatcher(registry.dispatch.bind(registry)),
      toolDefinitions: registry.getDefinitions(),
    },
  ).runTurn(turn);
  const finish = async () => ({
    result: await run,
    requests,
    effects,
    delivery: delivery.mock.calls,
  });
  return { a, b, model, requests, effects, finish };
}

describe("atividade no laço único (#1317)", () => {
  it("mostra a espera sem streaming e mede dois MCP idênticos em ordem inversa", async () => {
    const { activity, events, tools, provider } = observer();
    const { model, a, b, effects, requests, finish } = parallel(activity);
    await setImmediate();
    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toHaveProperty("onText");
    expect(provider().map((e) => e.phase)).toEqual(["started", "waiting"]);
    expect(provider()[1]).toMatchObject({ waitingFor: "provider", call: provider()[0]?.call });
    expect(tools()).toEqual([]);
    model.release();
    await setImmediate();
    expect(effects).toEqual(["A", "B"]);
    expect(provider().map((e) => e.phase)).toEqual(["started", "waiting", "completed"]);
    const starts = tools().filter((e) => e.phase === "started");
    expect(starts.map((e) => e.tool)).toEqual(["mcp", "mcp"]);
    expect(starts[0]?.call).not.toBe(starts[1]?.call);
    for (const start of starts)
      expect(
        tools()
          .filter((e) => e.call === start.call)
          .map((e) => e.phase),
      ).toEqual(["evaluating", "admitted", "started"]);
    b.release();
    await setImmediate();
    expect(requests).toHaveLength(1);
    expect(tools().at(-1)).toMatchObject({
      tool: "mcp",
      phase: "completed",
      call: starts[1]?.call,
    });
    a.release();
    const { result, delivery } = await finish();
    expect(delivery).toHaveLength(1);
    expect(requests).toHaveLength(2);
    expect(result.toolCalls?.map((c) => c.result)).toEqual([
      expect.stringContaining(secret + "A"),
      expect.stringContaining(secret + "B"),
    ]);
    expect(tools().at(-1)).toMatchObject({ tool: "mcp", phase: "failed", call: starts[0]?.call });
    expect(new Set(events.map((e) => e.call))).toHaveLength(4);
    for (const key of ["turn", "attemptId", "origin", "session", "agent", "task"])
      expect(new Set(events.map((e) => e[key]))).toHaveLength(1);
    expect(
      events.every((e, i) => e.seq === i && e.occurredAtMs === 9001 && Object.isFrozen(e)),
    ).toBe(true);
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(activity.producer.failure).toBeUndefined();
  });

  it("mantém pedidos, uso, entrega e efeitos quando o observador ou o relógio falham", async () => {
    const run = async (activity?: ConversationRuntimeOptions["activity"]) => {
      const { model, a, b, finish } = parallel(activity);
      model.release();
      b.release();
      a.release();
      return finish();
    };
    const baseline = await run();
    expect(baseline.effects).toEqual(["A", "B"]);
    expect(baseline.result.apiCalls).toBe(2);
    expect(baseline.result.usageTotal).toMatchObject({ inputTokens: 24, outputTokens: 6 });
    const fail = () => {
      throw new Error(secret);
    };
    const bad: [Partial<ActivityProducerOptions>, string][] = [
      [{ now: fail }, "projection"],
      [{ now: () => NaN }, "projection"],
      [{ publish: fail }, "publication"],
      [{ publish: () => Promise.reject(new Error(secret)) }, "publication"],
      [{ publish: () => false }, "publication"],
      [
        {
          publish: () => ({
            get then() {
              return fail();
            },
          }),
        },
        "publication",
      ],
    ];
    for (const [options, reason] of bad) {
      const { activity } = observer(options);
      expect(await run(activity)).toEqual(baseline);
      expect(activity.producer.failure).toEqual({
        subject: "observation",
        phase: "unavailable",
        reason,
      });
    }
    const { activity } = observer();
    expect(await run({ ...activity, context: fail })).toEqual(baseline);
    expect(activity.producer.failure?.reason).toBe("context");
    expect(await run(observer({ publish: () => new Promise(() => {}) }).activity)).toEqual(
      baseline,
    );
  });

  it("distingue veto, recusa do terminal, falha sem entrada e operação interna", async () => {
    const { activity, events, tools } = observer();
    const registry = createBuiltinRegistry();
    let count = 0;
    const dispatch = vi.fn(registry.dispatch.bind(registry));
    const calls = [
      proposal("terminal", { command: "printf 'DROP TABLE'" }),
      proposal("read_file", { path: secret + "/inexistente" }),
      proposal("mcp_" + secret),
      proposal("read_file", { path: "package.json" }),
      proposal("read_file", { path: secret }),
    ];
    let allowed = 4;
    const result = await runtime(() => Promise.resolve(count++ ? answer() : answer(...calls)), {
      activity,
      toolDispatcher: new RegistryToolDispatcher(dispatch),
      canDispatch: () => allowed-- > 0,
    }).runTurn(turn);
    expect(dispatch).toHaveBeenCalledTimes(4);
    expect(result.toolCalls).toHaveLength(4);
    expect(result.toolCalls?.[0]?.result).toContain('"refusal":"final"');
    const sequences = tools()
      .filter((e) => e.phase === "evaluating")
      .map(({ call }) => tools().filter((e) => e.call === call));
    expect(sequences.map((s) => s.map((e) => e.phase))).toEqual([
      ["evaluating", "admitted", "refused"],
      ["evaluating", "admitted", "started", "failed"],
      ["evaluating", "admitted", "failed"],
      ["evaluating", "admitted", "started", "completed"],
      ["evaluating", "refused"],
    ]);
    expect(sequences.map((s) => s.at(-1)?.tool)).toEqual([
      "terminal",
      "read_file",
      "unknown",
      "read_file",
      "unknown",
    ]);
    expect(JSON.stringify(events)).not.toContain(secret);
  });

  it("não confunde um nome registrado com uma execução confiável nem interpreta saída opaca", async () => {
    const { activity, tools } = observer();
    const registry = createBuiltinRegistry({ read_file: () => toolError(secret) });
    registry.register({
      name: "mcp_" + secret,
      toolset: "mcp-" + secret,
      schema: { description: secret, parameters: {} },
      handler: () => secret,
    });
    const same = proposal("mcp_" + secret);
    let count = 0;
    await runtime(
      () => Promise.resolve(count++ ? answer() : answer(proposal("read_file"), same, same)),
      {
        activity,
        toolDispatcher: new RegistryToolDispatcher(registry.dispatch.bind(registry)),
      },
    ).runTurn(turn);
    expect(tools().every((e) => e.tool === "unknown")).toBe(true);
    expect(tools().filter((e) => e.phase === "started")).toHaveLength(0);
    expect(tools().filter((e) => e.phase === "completed")).toHaveLength(0);
    expect(
      tools()
        .map((e) => e.phase)
        .slice(-3),
    ).toEqual(["returned", "returned", "returned"]);
    expect(new Set(tools().map((e) => e.call))).toHaveLength(3);
    const err = new Error(secret);
    const rejected = runtime(() => Promise.resolve(answer(proposal("terminal"))), {
      activity,
      toolDispatcher: { dispatch: () => Promise.reject(err) },
    });
    await expect(rejected.runTurn(turn)).rejects.toBe(err);
    expect(tools().at(-1)).toMatchObject({ tool: "unknown", phase: "failed" });
  });

  it("preserva o contexto recebido do filho na interrupção e na nova chamada", async () => {
    const { activity, events, provider } = observer();
    const context = {
      relation: "direct",
      profile: new ActivityId("profile"),
      session: new ActivityId("session"),
      task: new ActivityId("task"),
      turn: new ActivityId("turn"),
      agent: new ActivityId("agent"),
      parent: new ActivityId("agent"),
      attemptId: new ActivityId("attempt"),
      attempt: 0,
    } as const;
    activity.producer.emit(context, { subject: "task", phase: "started" });
    let interrupt = () => {};
    let count = 0;
    const result = await runtime(
      () => {
        if (count++) return Promise.resolve(answer());
        interrupt();
        return Promise.reject(new StreamAbortedError(emptyPartialStream));
      },
      { activity: { ...activity, context } },
    ).runTurn({
      ...turn,
      interruptSource: {
        arm: (f) => {
          interrupt = f;
          return () => {};
        },
      },
    });
    expect(result.apiCalls).toBe(2);
    expect(result.partialCalls).toBe(1);
    expect(provider().map((e) => e.phase)).toEqual([
      "started",
      "cancel_requested",
      "waiting",
      "cancelled",
      "started",
      "waiting",
      "completed",
    ]);
    expect(new Set(provider().map((e) => e.call))).toHaveLength(2);
    for (const key of ["origin", "turn", "attemptId", "parent", "agent", "session", "task"])
      expect(new Set(events.map((e) => e[key]))).toHaveLength(1);
    expect(events.every((e, i) => e.seq === i && e.attempt === 0)).toBe(true);
    expect(JSON.stringify(events)).not.toContain(secret);
  });

  it("distingue a solicitação de cancelamento de rejeição, falha ou resolução tardia", async () => {
    for (const terminal of ["cancelled", "failed", "completed"]) {
      const { activity, provider } = observer();
      const cancel = new AbortController();
      const gateModel = gate();
      const run = runtime(
        async () => {
          await gateModel.wait;
          if (terminal === "completed") return answer();
          throw Object.assign(new Error(secret), {
            name: terminal === "cancelled" ? "AbortError" : "Error",
          });
        },
        { activity },
      ).runTurn({ ...turn, signal: cancel.signal });
      await setImmediate();
      cancel.abort();
      await setImmediate();
      expect(provider().map((e) => e.phase)).toEqual(["started", "waiting", "cancel_requested"]);
      gateModel.release();
      await expect(run).rejects.toMatchObject({
        name: terminal === "failed" ? "ConversationTurnFailedError" : "ConversationCancelledError",
      });
      expect(provider().at(-1)?.phase).toBe(terminal);
      expect(new Set(provider().map((e) => e.call))).toHaveLength(1);
    }
  });

  it("não confirma cancelamento do MCP que retornou mesmo após o sinal", async () => {
    const { activity, tools } = observer();
    const cancel = new AbortController();
    const barrier = gate();
    const registry = createBuiltinRegistry();
    const [name] = registerServerTools(registry, secret, [{ name: "read_file" }], async () => {
      await barrier.wait;
      return { content: [] };
    });
    if (!name) throw new Error("MCP ausente");
    const run = runtime(() => Promise.resolve(answer(proposal(name))), {
      activity,
      toolDispatcher: new RegistryToolDispatcher(registry.dispatch.bind(registry)),
    }).runTurn({ ...turn, signal: cancel.signal });
    await setImmediate();
    cancel.abort();
    await setImmediate();
    expect(tools().at(-1)).toMatchObject({ phase: "cancel_requested", tool: "mcp" });
    barrier.release();
    await expect(run).rejects.toMatchObject({ name: "ConversationCancelledError" });
    expect(tools().at(-1)).toMatchObject({ phase: "completed", tool: "mcp" });
  });

  it("cria um turno independente e isola falha síncrona do modelo", async () => {
    const { activity, provider } = observer();
    const rt = runtime(
      () => {
        throw new Error(secret);
      },
      { activity },
    );
    for (let i = 0; i < 2; i++)
      await expect(rt.runTurn(turn)).rejects.toMatchObject({ name: "ConversationTurnFailedError" });
    expect(provider().map((e) => e.phase)).toEqual(["started", "failed", "started", "failed"]);
    expect(new Set(provider().map((e) => e.turn))).toHaveLength(2);
    expect(new Set(provider().map((e) => e.attemptId))).toHaveLength(2);
    expect(JSON.stringify(provider())).not.toContain(secret);
  });
});

describe("fronteiras anteriores e posteriores ao despacho (#1317)", () => {
  it("não atribui início a uma proposta inválida ou sem despachante", async () => {
    for (const malformed of [false, true]) {
      const { activity, tools } = observer();
      const call = proposal(secret);
      const run = runtime(
        () => Promise.resolve(answer(malformed ? { ...call, arguments: "" } : call)),
        { activity },
      ).runTurn(turn);
      await expect(run).rejects.toMatchObject({
        name: malformed ? "IncompleteToolCallError" : "UnexpectedToolCallError",
      });
      expect(tools().map((e) => e.phase)).toEqual(["evaluating", malformed ? "failed" : "refused"]);
    }
  });

  it("exige a confirmação de aborto pelo cliente MCP", async () => {
    const { activity, tools } = observer();
    const cancel = new AbortController();
    const registry = createBuiltinRegistry();
    const [name] = registerServerTools(registry, secret, [{ name: "terminal" }], () => {
      cancel.abort();
      throw Object.assign(new Error(secret), { name: "AbortError" });
    });
    if (!name) throw new Error("MCP ausente");
    const run = runtime(() => Promise.resolve(answer(proposal(name))), {
      activity,
      toolDispatcher: new RegistryToolDispatcher(registry.dispatch.bind(registry)),
    }).runTurn({ ...turn, signal: cancel.signal });
    await expect(run).rejects.toMatchObject({ name: "ConversationCancelledError" });
    expect(tools().map((e) => e.phase)).toEqual([
      "evaluating",
      "admitted",
      "started",
      "cancel_requested",
      "cancelled",
    ]);
    expect(tools().at(-1)?.tool).toBe("mcp");
  });
});

it("comprova no disco o limite da política antes de iniciar o terminal", async ({
  onTestFinished,
}) => {
  const cwd = mkdtempSync(join(tmpdir(), "lohra-watch-"));
  onTestFinished(() => {
    rmSync(cwd, { recursive: true, force: true });
  });
  const { activity, events, tools } = observer();
  const registry = createBuiltinRegistry();
  let count = 0;
  const denied = proposal("terminal", { cwd, command: "printf 'DROP TABLE' > negada" });
  const allowed = proposal("terminal", { cwd, command: "printf " + secret + " > aceita" });
  const result = await runtime(
    () => Promise.resolve(count++ ? answer() : answer(denied, allowed)),
    {
      activity,
      toolDispatcher: new RegistryToolDispatcher(registry.dispatch.bind(registry)),
    },
  ).runTurn(turn);
  expect(result.toolCalls?.[0]?.result).toContain('"refusal":"final"');
  expect(readdirSync(cwd)).toEqual(["aceita"]);
  expect(readFileSync(join(cwd, "aceita"), "utf8")).toBe(secret);
  expect(
    tools()
      .filter((e) => e.tool === "terminal")
      .map((e) => e.phase),
  ).toEqual(["refused", "started", "completed"]);
  expect(JSON.stringify(events)).not.toContain(secret);
});

it("não executa o acessor da causa ao observar uma falha de despacho após o sinal", async () => {
  const { activity } = observer();
  const cancel = new AbortController();
  const err = new Error(secret);
  const getter = vi.fn(() => {
    throw new Error("acesso indevido");
  });
  Object.defineProperty(err, "cause", { get: getter });
  const run = runtime(() => Promise.resolve(answer(proposal(secret))), {
    activity,
    toolDispatcher: {
      dispatch: () => {
        cancel.abort();
        return Promise.reject(err);
      },
    },
  }).runTurn({ ...turn, signal: cancel.signal });
  await expect(run).rejects.toBe(err);
  expect(getter).not.toHaveBeenCalled();
});

describe("confirmação de cancelamento antes de produzir o envelope (#1317)", () => {
  it.each([
    ["motivo original", "cancelled"],
    ["texto privado", "cancelled"],
    ["causa original", "cancelled"],
    ["outro erro com a mesma mensagem", "failed"],
    ["acessor de causa", "failed"],
    ["retorno de erro tardio", "failed"],
  ])("MCP com %s", async (kind, expected) => {
    const { activity, tools, events } = observer();
    const cancel = new AbortController();
    const registry = createBuiltinRegistry();
    const reason = new Error(secret);
    const getter = vi.fn(() => reason);
    const [name] = registerServerTools(registry, secret, [{ name: "read_file" }], () => {
      cancel.abort(kind === "texto privado" ? secret : reason);
      if (kind === "causa original") throw new Error(secret, { cause: reason });
      if (kind === "outro erro com a mesma mensagem") throw new Error(secret);
      if (kind === "acessor de causa")
        throw Object.defineProperty(new Error(secret), "cause", { get: getter });
      if (kind === "retorno de erro tardio")
        return { isError: true, content: [{ type: "text", text: "command cancelled" }] };
      cancel.signal.throwIfAborted();
    });
    if (!name) throw new Error("MCP ausente");
    const run = runtime(() => Promise.resolve(answer(proposal(name))), {
      activity,
      toolDispatcher: new RegistryToolDispatcher(registry.dispatch.bind(registry)),
    }).runTurn({ ...turn, signal: cancel.signal });
    await expect(run).rejects.toMatchObject({ name: "ConversationCancelledError" });
    expect(getter).not.toHaveBeenCalled();
    expect(tools().map((e) => e.phase)).toEqual([
      "evaluating",
      "admitted",
      "started",
      "cancel_requested",
      expected,
    ]);
    expect(tools().at(-1)?.tool).toBe("mcp");
    expect(JSON.stringify(events)).not.toContain(secret);
  });

  it("registra o motivo lançado pelo transporte e preserva o erro e o uso originais do turno", async () => {
    for (const reason of [new Error(secret), secret]) {
      const { activity, provider } = observer();
      for (const watch of [false, true]) {
        const cancel = new AbortController();
        const run = runtime(
          ({ signal }) => {
            cancel.abort(reason);
            signal.throwIfAborted();
            return Promise.resolve(answer());
          },
          watch ? { activity } : {},
        ).runTurn({ ...turn, signal: cancel.signal });
        await expect(run).rejects.toMatchObject({
          name: "ConversationTurnFailedError",
          apiCalls: 1,
          usageTotal: null,
        });
      }
      expect(provider().map((e) => e.phase)).toEqual(["started", "cancel_requested", "cancelled"]);
      expect(JSON.stringify(provider())).not.toContain(secret);
    }
  });

  it("mantém o custo e a repetição ao observar uma falha independente após reorientação", async () => {
    const { activity, provider } = observer();
    let interrupt = () => {};
    let count = 0;
    const result = await runtime(
      () => {
        if (count++) return Promise.resolve(answer());
        interrupt();
        return Promise.reject(new Error(secret));
      },
      { activity },
    ).runTurn({
      ...turn,
      interruptSource: {
        arm: (f) => {
          interrupt = f;
          return () => {};
        },
      },
    });
    expect(result).toMatchObject({ apiCalls: 2, partialCalls: 1 });
    expect(provider().map((e) => e.phase)).toEqual([
      "started",
      "cancel_requested",
      "waiting",
      "failed",
      "started",
      "waiting",
      "completed",
    ]);
  });

  it.each([
    ["limpeza confirmada", "cancelled", "command cancelled"],
    ["falha prévia de texto idêntico", "failed", "command cancelled"],
    ["prazo anterior ao sinal", "failed", "command timed out after 1000ms"],
    [
      "saída inesperada do supervisor",
      "failed",
      "command cancelled; macOS cleanup failed: unexpected supervisor exit: ",
    ],
  ])("terminal do Mac com %s", async (kind, expected, detail) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "lohra-watch-mac-")));
    onTestFinished(() => {
      vi.restoreAllMocks();
      vi.resetAllMocks();
      rmSync(root, { recursive: true, force: true });
    });
    vi.mocked(platform).mockReturnValue("darwin");
    const clock = vi.spyOn(process.hrtime, "bigint").mockReturnValue(0n);
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("grupo ausente"), { code: "ESRCH" });
    });
    const child = new ChildProcess();
    Object.defineProperties(child, {
      pid: { value: 444444 },
      connected: { value: true },
      send: { value: vi.fn(() => true) },
      disconnect: { value: vi.fn() },
      stdout: { value: new PassThrough() },
      stderr: { value: new PassThrough() },
    });
    vi.mocked(spawn).mockReturnValueOnce(child);
    const { activity, tools, events } = observer();
    const cancel = new AbortController();
    const registry = createBuiltinRegistry();
    prepareChatTerminal(
      new Map<string, string | true>([
        ["--terminal-mac", true],
        ["--terminal-mac-timeout", "1"],
      ]),
      root,
    )?.install(registry, () => cancel.signal);
    const dispatch = vi.fn(registry.dispatch.bind(registry));
    const command = "printf " + secret;
    const run = runtime(() => Promise.resolve(answer(proposal("terminal", { command }))), {
      activity,
      toolDispatcher: new RegistryToolDispatcher(dispatch),
    }).runTurn({ ...turn, signal: cancel.signal });
    await setImmediate();
    const start = tools().at(-1);
    if (kind === "prazo anterior ao sinal") clock.mockReturnValue(1_000_000_000n);
    child.emit("message", "ready");
    if (kind === "falha prévia de texto idêntico")
      child.emit("message", { kind: "error", message: "command cancelled" });
    cancel.abort(new Error(secret));
    const exit = kind === "saída inesperada do supervisor" ? "SIGTERM" : "SIGKILL";
    child.emit("exit", null, exit);
    child.emit("close", null, exit);
    await expect(run).rejects.toMatchObject({ name: "ConversationCancelledError" });
    expect(start).toMatchObject({ phase: "started", tool: "terminal" });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.settledResults[0]).toEqual({
      type: "fulfilled",
      value: toolError(detail, { command }),
    });
    expect(tools().map((e) => e.phase)).toEqual([
      "evaluating",
      "admitted",
      "started",
      "cancel_requested",
      expected,
    ]);
    expect(JSON.stringify(events)).not.toContain(secret);
  });
});
