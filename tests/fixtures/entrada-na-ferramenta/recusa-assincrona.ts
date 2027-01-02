import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import type { CapacityContext } from "../../../src/orchestration/capacity-action.js";
import { MAX_CAPACITY_QUEUE } from "../../../src/orchestration/capacity-policy.js";
import {
  composeToolCapacity,
  type ToolCapacityEvent,
  withToolCapacity,
} from "../../../src/tools/capacity.js";
import { toolError } from "../../../src/tools/envelope.js";
import { ToolRegistry } from "../../../src/tools/registry.js";
import type { RegistryDispatch, ToolArguments } from "../../../src/tools/types.js";

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type Mode = "ausente" | "geração" | "cancelamento" | "prazo";
type Delivery = "direta" | "fila" | "cópia" | "spread" | "JSON" | "projeção";
type Job = { name: string; args: ToolArguments };
type BoundJob = Job & { lookup: RegistryDispatch };

function copyForDelivery(args: ToolArguments, delivery: Delivery): ToolArguments {
  switch (delivery) {
    case "cópia":
      return structuredClone(args);
    case "spread":
      return { ...args };
    case "JSON":
      return JSON.parse(JSON.stringify(args)) as ToolArguments;
    case "projeção":
      return { texto: args.texto };
    default:
      return args;
  }
}

export function testAsyncRefusal(
  getState: () => {
    context: CapacityContext;
    phases: () => unknown[];
  },
): void {
  it.each(
    (["ausente", "geração", "cancelamento", "prazo"] as const).flatMap((mode) =>
      [false, true].flatMap((observed) =>
        (["direta", "fila", "cópia", "spread", "JSON", "projeção"] as const).map((delivery) => ({
          mode,
          observed,
          delivery,
        })),
      ),
    ),
  )(
    "a recusa assíncrona mantém a decisão de $mode com observação $observed via $delivery",
    async ({ mode, observed, delivery }: { mode: Mode; observed: boolean; delivery: Delivery }) => {
      const { context, phases } = getState();
      const arrived = pending<undefined>();
      const resume = pending<undefined>();
      const formatted = pending<string>();
      const abort = new AbortController();
      const registry = new ToolRegistry();
      const effects: unknown[][] = [];
      const handler = vi.fn(() => {
        effects.push(phases());
        return "efeito";
      });
      const isQueue = delivery !== "direta";
      if (isQueue) expect(typeof registry.captureDispatch).toBe("function");
      const job = pending<BoundJob>();
      const consumer = async () => {
        const { name, args, lookup } = await job.promise;
        await resume.promise;
        return lookup(name, copyForDelivery(args, delivery));
      };
      // Inicia o consumidor antes de qualquer escopo da admissão.
      const worker = isQueue ? consumer() : undefined;
      const original = vi.fn(async (name: string, args: ToolArguments) => {
        if (worker !== undefined) job.resolve({ name, args, lookup: registry.captureDispatch() });
        arrived.resolve(undefined);
        await resume.promise;
        const outcome = "host:" + (await (worker ?? registry.dispatch(name, args)));
        formatted.resolve(outcome);
        return outcome;
      });
      const executor = vi.fn(registry.dispatch.bind(registry));
      const events: ToolCapacityEvent[] = [];
      const cancel = vi.spyOn(context.repo, "cancel");
      const start = vi.spyOn(context.repo, "start");
      const configured = composeToolCapacity(isQueue ? executor : original, (raw) => raw, context, {
        registry,
        refusal: isQueue ? { mode: "queue", format: original } : { mode: "direct" },
        ...(mode === "prazo" ? { deadlineMs: Date.now() + 180 } : {}),
        ...(observed
          ? {
              observe(event) {
                events.push(event);
              },
            }
          : {}),
      });
      const dispatch = composeToolCapacity(configured, (raw) => raw);
      const expected = "host:" + toolError("Unknown tool: local");
      const args = Object.freeze({ texto: "pedido privado" });
      const task = dispatch("local", args, { signal: abort.signal }).catch(
        (error: unknown) => error,
      );
      await arrived.promise;
      let positive: string | undefined;
      try {
        expect(phases()).toEqual(["reserved"]);
        if (mode === "cancelamento") abort.abort("motivo privado");
        if (mode === "cancelamento" || mode === "prazo") {
          const reason = mode === "cancelamento" ? "CAPACITY_CANCELLED" : "CAPACITY_DEADLINE";
          expect(((await task) as Error).message).toBe(reason);
          expect(cancel).toHaveBeenCalledTimes(1);
          expect(phases()).toEqual([]);
        }
        if (mode !== "ausente") {
          registry.register({
            name: "local",
            toolset: "local",
            schema: { description: "", parameters: {} },
            handler,
          });
        }
        if (mode === "cancelamento" || mode === "prazo") {
          // Uma chamada independente usa a mesma grafia e a nova geração
          // enquanto o primeiro adaptador ainda está suspenso.
          const continuation = pending<() => Promise<string>>();
          const accepted = continuation.promise.then((lookup) => lookup());
          const validDispatch = (name: string, submitted: ToolArguments) => {
            const lookup = registry.captureDispatch();
            const copied = structuredClone(submitted);
            continuation.resolve(async () => {
              const first = lookup(name, copied);
              await expect(lookup(name, copied)).resolves.toBe(toolError("Unknown tool: local"));
              return first;
            });
            return accepted;
          };
          const base = delivery === "cópia" ? validDispatch : registry.dispatch.bind(registry);
          const valid = withToolCapacity(base, context, registry);
          positive = await valid("local", args);
          expect(positive).toBe("efeito");
        }
      } finally {
        resume.resolve(undefined);
      }
      expect(await formatted.promise).toBe(expected);
      const result = await task;
      if (mode === "ausente" || mode === "geração") expect(result).toBe(expected);
      expect(original).toHaveBeenCalledTimes(1);
      expect(executor).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(effects).toEqual(positive === undefined ? [] : [["active"]]);
      expect(start).toHaveBeenCalledTimes(positive === undefined ? 0 : 1);
      expect(phases()).toEqual([]);
      await nextTurn();
      expect(
        events.map((event) => (event.phase === "finished" ? event.outcome : event.phase)),
      ).toEqual(
        observed ? ["queued", "reserved", mode === "cancelamento" ? "cancelled" : "denied"] : [],
      );
    },
  );

  it.each(
    [false, true].flatMap((observed) =>
      [false, true].flatMap((coordinated) =>
        [false, true].map((identical) => ({ observed, coordinated, identical })),
      ),
    ),
  )(
    "a ação independente executa com recusa pendente ($observed/$coordinated/$identical)",
    async ({ observed, coordinated, identical }) => {
      const { context, phases } = getState();
      const registry = new ToolRegistry();
      expect(typeof registry.captureDispatch).toBe("function");
      const started = pending<undefined>();
      const resume = pending<undefined>();
      const formatted = pending<string>();
      const abort = new AbortController();
      const waitingRefusal = pending<BoundJob>();
      const refusalConsumer = waitingRefusal.promise.then(async ({ name, args, lookup }) => {
        await resume.promise;
        return lookup(name, structuredClone(args));
      });
      const events: ToolCapacityEvent[] = [];
      const guard = {
        registry,
        ...(observed
          ? {
              observe: (event: ToolCapacityEvent) => {
                events.push(event);
              },
            }
          : {}),
      };
      const adapter = async (name: string, args: Job["args"]) => {
        waitingRefusal.resolve({ name, args, lookup: registry.captureDispatch() });
        started.resolve(undefined);
        const output = "adaptado:" + (await refusalConsumer);
        formatted.resolve(output);
        return output;
      };
      const executor = vi.fn(registry.dispatch.bind(registry));
      const refused = composeToolCapacity(executor, (raw) => raw, context, {
        ...guard,
        refusal: { mode: "queue", format: adapter },
      });
      const original = Object.freeze({ payload: "recusada" });
      const permitted = identical ? original : { payload: "válida" };
      const result = refused("local", original, { signal: abort.signal });
      await started.promise;
      abort.abort();
      await expect(result).rejects.toThrow("CAPACITY_CANCELLED");

      const effects: unknown[][] = [];
      const handler = vi.fn((args: Job["args"]) => {
        effects.push(phases());
        expect(args).toEqual(permitted);
        return "feito";
      });
      registry.register({
        name: "local",
        toolset: "local",
        schema: { description: "", parameters: {} },
        handler,
      });

      const ready = pending<Job>();
      const independentConsumer = ready.promise.then(({ name, args }) =>
        registry.dispatch(name, structuredClone(args)),
      );
      const queued = (name: string, args: Job["args"]) => {
        ready.resolve({ name, args });
        return independentConsumer;
      };
      const independent = coordinated
        ? composeToolCapacity(queued, (raw) => raw, context, guard)
        : withToolCapacity(registry.dispatch.bind(registry));
      let valid: string;
      try {
        valid = await independent("local", permitted);
      } finally {
        resume.resolve(undefined);
      }
      expect(await formatted.promise).toBe("adaptado:" + toolError("Unknown tool: local"));
      expect(executor).not.toHaveBeenCalled();
      expect(valid).toBe("feito");
      expect(handler).toHaveBeenCalledTimes(1);
      expect(effects).toEqual(coordinated ? [["active"]] : [[]]);
      expect(original).toEqual({ payload: "recusada" });
      expect(phases()).toEqual([]);
      await nextTurn();
      expect(JSON.stringify(events)).not.toMatch(/payload|recusada|válida|Unknown/u);
    },
  );

  it.each([false, true].flatMap((observed) => [false, true].map((empty) => ({ observed, empty }))))(
    "preserva os dados e a recusa do adaptador ($observed/$empty)",
    async ({ observed, empty }) => {
      const { context, phases } = getState();
      const events: ToolCapacityEvent[] = [];
      const registry = new ToolRegistry();
      const handler = vi.fn(() => "efeito");
      registry.register({
        name: "local",
        toolset: "local",
        schema: { description: "", parameters: {} },
        handler,
      });
      const business = Object.freeze(
        empty
          ? {}
          : {
              dado: "privado",
              aninhado: Object.freeze({ resultados: Object.freeze([2, 5]) }),
              "lohra-refusal-dado-legítimo": null,
            },
      );
      expect(typeof registry.captureDispatch).toBe("function");
      const captured = pending<RegistryDispatch>();
      const base = vi.fn(async (name: string, args: Readonly<Record<string, unknown>>) => {
        if (name === "ausente") captured.resolve(registry.captureDispatch());
        const response = await registry.dispatch(name, args);
        return name === "ausente" ? `host:${JSON.stringify(args)}:${response}` : "host:" + response;
      });
      const start = vi.spyOn(context.repo, "start");
      const cancel = vi.spyOn(context.repo, "cancel");
      const dispatch = composeToolCapacity(base, (raw) => raw, context, {
        registry,
        refusal: { mode: "direct" },
        ...(observed
          ? {
              observe: (event: ToolCapacityEvent) => {
                events.push(event);
              },
            }
          : {}),
      });
      await expect(dispatch("ausente", business)).resolves.toBe(
        `host:${JSON.stringify(business)}:${toolError("Unknown tool: ausente")}`,
      );
      const args = base.mock.calls[0]?.[1];
      if (args === undefined) throw new Error("o adaptador não recebeu os dados da recusa");
      expect(base).toHaveBeenCalledExactlyOnceWith("ausente", business);
      expect(base.mock.calls[0]).toHaveLength(2);
      expect(args).toBe(business);
      expect(Reflect.ownKeys(args)).toEqual(Reflect.ownKeys(business));
      expect(handler).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledTimes(1);

      // A cópia continua recusada depois do fim do formatador e da
      // instalação de um handler. A chamada independente continua normal.
      registry.register({
        name: "ausente",
        toolset: "local",
        schema: { description: "", parameters: {} },
        handler,
      });
      const copied = JSON.parse(JSON.stringify(args)) as typeof args;
      const lookup = await captured.promise;
      await expect(lookup("ausente", copied)).resolves.toBe(toolError("Unknown tool: ausente"));
      expect(handler).not.toHaveBeenCalled();
      const valid = composeToolCapacity(base, (raw) => raw, context, { registry });
      await expect(valid("local", {})).resolves.toBe("host:efeito");
      expect(handler).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(1);
      expect(phases()).toEqual([]);
      await nextTurn();
      expect(
        events.map((event) => (event.phase === "finished" ? event.outcome : event.phase)),
      ).toEqual(observed ? ["queued", "reserved", "denied"] : []);
      expect(JSON.stringify(events)).not.toMatch(/aninhado|privado|lohra-refusal/u);
    },
  );

  it("conserva aviso personalizado com dados serializados dentro de um envelope", async () => {
    const { context } = getState();
    const registry = new ToolRegistry();
    const business = { texto: "aviso", dados: { tentativa: 2 } };
    const base = async (name: string, args: Readonly<Record<string, unknown>>) => {
      const refusal = await registry.dispatch(name, args);
      return toolError(`host:${JSON.stringify(args)}:${refusal}`);
    };
    const dispatch = composeToolCapacity(base, (raw) => raw, context, {
      registry,
      refusal: { mode: "direct" },
    });
    await expect(dispatch("ausente", business)).resolves.toBe(
      toolError(`host:${JSON.stringify(business)}:${toolError("Unknown tool: ausente")}`),
    );
  });

  it("preserva o aviso que enumera todos os campos do adaptador", async () => {
    const { context } = getState();
    const registry = new ToolRegistry();
    const base = async (name: string, args: Readonly<Record<string, unknown>>) => {
      const refusal = await registry.dispatch(name, args);
      return `host ${Object.keys(args).join(" ")}: ${refusal}`;
    };
    const dispatch = composeToolCapacity(base, (raw) => raw, context, {
      registry,
      refusal: { mode: "direct" },
    });
    await expect(dispatch("ausente", { texto: "aviso" })).resolves.toBe(
      "host texto: " + toolError("Unknown tool: ausente"),
    );
  });

  it.each([false, true].flatMap((observed) => [false, true].map((empty) => ({ observed, empty }))))(
    "preserva a mensagem calculada a partir dos campos visíveis ($observed/$empty)",
    async ({ observed, empty }) => {
      const { context, phases } = getState();
      const registry = new ToolRegistry();
      const business = Object.freeze(empty ? {} : { filtro: "local" });
      const base = vi.fn(async (name: string, args: Readonly<Record<string, unknown>>) => {
        await registry.dispatch(name, args);
        const keys = Object.keys(args);
        const reason =
          keys.length === 0 ? "Ação indisponível no perfil" : "Não foi possível aplicar os filtros";
        return toolError(`${reason} (${String(keys.length)})`);
      });
      const expected = await base("ausente", business);
      base.mockClear();
      const enter = vi.spyOn(context.repo, "start");
      const cancel = vi.spyOn(context.repo, "cancel");
      const events: ToolCapacityEvent[] = [];
      const dispatch = composeToolCapacity(base, (raw) => raw, context, {
        registry,
        refusal: { mode: "direct" },
        ...(observed
          ? {
              observe: (event: ToolCapacityEvent) => {
                events.push(event);
              },
            }
          : {}),
      });
      await expect(dispatch("ausente", business)).resolves.toBe(expected);
      expect(base).toHaveBeenCalledExactlyOnceWith("ausente", business);
      expect(base.mock.calls[0]).toHaveLength(2);
      expect(base.mock.calls[0]?.[1]).toBe(business);
      expect(enter).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(phases()).toEqual([]);
      await nextTurn();
      expect(
        events.map((event) => (event.phase === "finished" ? event.outcome : event.phase)),
      ).toEqual(observed ? ["queued", "reserved", "denied"] : []);
    },
  );

  it.each(
    [false, true].flatMap((observed) =>
      [false, true].map((hasFormat) => ({ observed, hasFormat })),
    ),
  )(
    "a fila declarada não enfileira a recusa do registro ($observed/$hasFormat)",
    async ({ observed, hasFormat }) => {
      const { context, phases } = getState();
      const registry = new ToolRegistry();
      const job = pending<Job>();
      const worker = job.promise.then(({ name, args }) =>
        registry.dispatch(name, { texto: args.texto }),
      );
      const executor = vi.fn((name: string, args: ToolArguments) => {
        job.resolve({ name, args });
        return worker;
      });
      const args = Object.freeze({ texto: "privado" });
      const format = vi.fn((name: string, payload: ToolArguments) =>
        toolError(`host:${name}:${Object.keys(payload).join(",")}`),
      );
      const events: ToolCapacityEvent[] = [];
      const guard = {
        registry,
        refusal: { mode: "queue" as const, ...(hasFormat ? { format } : {}) },
        ...(observed
          ? {
              observe: (event: ToolCapacityEvent) => {
                events.push(event);
              },
            }
          : {}),
      };
      const start = vi.spyOn(context.repo, "start");
      const cancel = vi.spyOn(context.repo, "cancel");
      const configured = composeToolCapacity(executor, (raw) => raw, context, guard);
      const dispatch = composeToolCapacity(configured, (raw) => raw);
      await expect(dispatch("local", args)).resolves.toBe(
        hasFormat ? toolError("host:local:texto") : toolError("Unknown tool: local"),
      );
      expect(format).toHaveBeenCalledTimes(hasFormat ? 1 : 0);
      if (hasFormat) {
        expect(format).toHaveBeenCalledExactlyOnceWith("local", args);
        expect(format.mock.calls[0]?.[1]).toBe(args);
      }
      expect(executor).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(phases()).toEqual([]);

      const handler = vi.fn((provided: ToolArguments) => {
        expect(provided).toEqual(args);
        expect(phases()).toEqual(["active"]);
        return "feito";
      });
      registry.register({
        name: "local",
        toolset: "local",
        schema: { description: "", parameters: {} },
        handler,
      });
      const valid = composeToolCapacity(executor, (raw) => raw, context, guard);
      await expect(valid("local", args)).resolves.toBe("feito");
      expect(executor).toHaveBeenCalledExactlyOnceWith("local", args);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(phases()).toEqual([]);
      await nextTurn();
      expect(events.map(({ phase }) => phase)).toEqual(
        observed
          ? ["queued", "reserved", "finished", "queued", "reserved", "entered", "finished"]
          : [],
      );
    },
  );

  it.each(
    (["fila", "cópia", "spread", "JSON", "projeção"] as const).flatMap((delivery) =>
      [false, true].map((observed) => ({ delivery, observed })),
    ),
  )(
    "o consumidor de $delivery mantém a recusa após o retorno do formatador ($observed)",
    async ({ delivery, observed }) => {
      const { context, phases } = getState();
      const registry = new ToolRegistry();
      expect(typeof registry.captureDispatch).toBe("function");
      const job = pending<BoundJob>();
      const resume = pending<undefined>();
      const consumer = job.promise.then(async ({ name, args, lookup }) => {
        await resume.promise;
        return lookup(name, copyForDelivery(args, delivery));
      });
      const args = Object.freeze({ texto: "privado" });
      const format = vi.fn((name: string, payload: ToolArguments) => {
        job.resolve({ name, args: payload, lookup: registry.captureDispatch() });
        return toolError("host: aguardando consulta da recusa");
      });
      const executor = vi.fn(registry.dispatch.bind(registry));
      const events: ToolCapacityEvent[] = [];
      const cancel = vi.spyOn(context.repo, "cancel");
      const start = vi.spyOn(context.repo, "start");
      const dispatch = composeToolCapacity(executor, (raw) => raw, context, {
        registry,
        refusal: { mode: "queue", format },
        ...(observed
          ? {
              observe: (event: ToolCapacityEvent) => {
                events.push(event);
              },
            }
          : {}),
      });
      await expect(dispatch("local", args)).resolves.toBe(
        toolError("host: aguardando consulta da recusa"),
      );
      expect(format).toHaveBeenCalledExactlyOnceWith("local", args);
      expect(executor).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(phases()).toEqual([]);
      const handler = vi.fn((provided: ToolArguments) => {
        expect(provided).toBe(args);
        expect(phases()).toEqual(["active"]);
        return "feito";
      });
      registry.register({
        name: "local",
        toolset: "local",
        schema: { description: "", parameters: {} },
        handler,
      });
      const independent = withToolCapacity(executor, context, registry);
      try {
        await expect(independent("local", args)).resolves.toBe("feito");
      } finally {
        resume.resolve(undefined);
      }
      await expect(consumer).resolves.toBe(toolError("Unknown tool: local"));
      expect(executor).toHaveBeenCalledExactlyOnceWith("local", args);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(phases()).toEqual([]);
      await nextTurn();
      expect(
        events.map((event) => (event.phase === "finished" ? event.outcome : event.phase)),
      ).toEqual(observed ? ["queued", "reserved", "denied"] : []);
    },
  );

  it.each([false, true].flatMap((observed) => [false, true].map((empty) => ({ observed, empty }))))(
    "uma recusa sem modo mantém a resposta padrão e não chama o adaptador ($observed/$empty)",
    async ({ observed, empty }) => {
      const { context, phases } = getState();
      const registry = new ToolRegistry();
      const business = Object.freeze(empty ? {} : { filtro: "local" });
      const base = vi.fn(async (name: string, args: ToolArguments) => {
        await registry.dispatch(name, args);
        return toolError(`host:${Object.keys(args).join(",")}`);
      });
      const events: ToolCapacityEvent[] = [];
      const cancel = vi.spyOn(context.repo, "cancel");
      const start = vi.spyOn(context.repo, "start");
      const dispatch = composeToolCapacity(base, (raw) => raw, context, {
        registry,
        ...(observed
          ? {
              observe: (event: ToolCapacityEvent) => {
                events.push(event);
              },
            }
          : {}),
      });
      await expect(dispatch("ausente", business)).resolves.toBe(toolError("Unknown tool: ausente"));
      expect(base).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(phases()).toEqual([]);
      await nextTurn();
      expect(
        events.map((event) => (event.phase === "finished" ? event.outcome : event.phase)),
      ).toEqual(observed ? ["queued", "reserved", "denied"] : []);
      const uncoordinated = withToolCapacity(base);
      await expect(uncoordinated("ausente", business)).resolves.toBe(
        toolError(empty ? "host:" : "host:filtro"),
      );
      expect(base).toHaveBeenCalledExactlyOnceWith("ausente", business);
      expect(base.mock.calls[0]).toHaveLength(2);
      expect(base.mock.calls[0]?.[1]).toBe(business);
    },
  );

  it.each(
    (["ausente", "geração", "cancelamento", "prazo"] as const).flatMap((mode) =>
      [false, true].map((observed) => ({ mode, observed })),
    ),
  )(
    "consumidor sem declaração não recebe a recusa de $mode ($observed)",
    async ({ mode, observed }) => {
      const { context, phases } = getState();
      const registry = new ToolRegistry();
      const pendingJob = pending<Job>();
      const enqueued = pending<undefined>();
      const resume = pending<undefined>();
      const abort = new AbortController();
      const consumer = pendingJob.promise.then(async ({ name, args }) => {
        await resume.promise;
        return registry.dispatch(name, { texto: args.texto });
      });
      const execute = vi.fn((name: string, args: ToolArguments) => {
        pendingJob.resolve({ name, args });
        enqueued.resolve(undefined);
        return consumer;
      });
      const events: ToolCapacityEvent[] = [];
      const cancel = vi.spyOn(context.repo, "cancel");
      const start = vi.spyOn(context.repo, "start");
      const dispatch = composeToolCapacity(execute, (raw) => raw, context, {
        registry,
        ...(mode === "prazo" ? { deadlineMs: Date.now() + 180 } : {}),
        ...(observed
          ? {
              observe: (event: ToolCapacityEvent) => {
                events.push(event);
              },
            }
          : {}),
      });
      const business = Object.freeze({ texto: "privado" });
      const outcome = dispatch("local", business, { signal: abort.signal }).catch(
        (error: unknown) => error,
      );
      const queued = await Promise.race([
        outcome.then(() => false),
        enqueued.promise.then(() => true),
      ]);
      const effects: unknown[][] = [];
      const handler = vi.fn((args: ToolArguments) => {
        expect(args).toEqual(business);
        effects.push(phases());
        return "feito";
      });
      const register = () => {
        registry.register({
          name: "local",
          toolset: "local",
          schema: { description: "", parameters: {} },
          handler,
        });
      };
      if (queued && mode === "cancelamento") abort.abort();
      if (queued && (mode === "cancelamento" || mode === "prazo")) await outcome;
      if (mode !== "ausente") register();
      resume.resolve(undefined);
      const refused = await outcome;
      if (queued) await consumer;

      if (mode === "ausente") register();
      const valid = withToolCapacity(registry.dispatch.bind(registry), context, registry);
      await expect(valid("local", business)).resolves.toBe("feito");
      expect(queued).toBe(false);
      expect(refused).toBe(toolError("Unknown tool: local"));
      expect(execute).not.toHaveBeenCalled();
      expect(handler).toHaveBeenCalledTimes(1);
      expect(effects).toEqual([["active"]]);
      expect(start).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(phases()).toEqual([]);
      await nextTurn();
      expect(
        events.map((event) => (event.phase === "finished" ? event.outcome : event.phase)),
      ).toEqual(observed ? ["queued", "reserved", "denied"] : []);
    },
  );

  it("limita formatações pendentes e libera o limite quando elas concluírem", async () => {
    const registry = new ToolRegistry();
    const finish = pending<string>();
    const format = vi.fn(() => finish.promise);
    const pendingRefusals = Array.from({ length: MAX_CAPACITY_QUEUE }, () =>
      registry.formatDispatchRefusal("ausente", format),
    );
    try {
      await expect(registry.formatDispatchRefusal("ausente", format)).resolves.toBe(
        toolError("Unknown tool: ausente"),
      );
      expect(format).toHaveBeenCalledTimes(MAX_CAPACITY_QUEUE);
    } finally {
      finish.resolve("recusa do host");
      await Promise.all(pendingRefusals);
    }
    await expect(registry.formatDispatchRefusal("ausente", format)).resolves.toBe("recusa do host");
    expect(format).toHaveBeenCalledTimes(MAX_CAPACITY_QUEUE + 1);
  });
}
