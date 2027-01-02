import { AsyncLocalStorage } from "node:async_hooks";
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

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type Mode = "ausente" | "geração" | "cancelamento" | "prazo";
type Delivery = "direta" | "fila" | "cópia" | "spread" | "JSON";

export function testAsyncRefusal(
  getState: () => {
    context: CapacityContext;
    phases: () => unknown[];
  },
): void {
  it.each(
    (["ausente", "geração", "cancelamento", "prazo"] as const).flatMap((mode) =>
      [false, true].flatMap((observed) =>
        (["direta", "fila", "cópia", "spread", "JSON"] as const).map((delivery) => ({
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
      type Request = { name: string; args: Readonly<Record<string, unknown>> };
      const job = pending<Request>();
      const consumer = async () => {
        const { name, args } = await job.promise;
        await resume.promise;
        if (delivery === "cópia") return registry.dispatch(name, structuredClone(args));
        if (delivery === "spread") return registry.dispatch(name, { ...args });
        if (delivery === "JSON") {
          const copied = JSON.parse(JSON.stringify(args)) as Request["args"];
          return registry.dispatch(name, copied);
        }
        return registry.dispatch(name, args);
      };
      // Inicia o consumidor antes de qualquer escopo da admissão.
      const worker = delivery === "direta" ? undefined : consumer();
      const original = vi.fn(async (name: string, args: Request["args"]) => {
        job.resolve({ name, args });
        arrived.resolve(undefined);
        await resume.promise;
        const outcome = "host:" + (await (worker ?? registry.dispatch(name, args)));
        formatted.resolve(outcome);
        return outcome;
      });
      const events: ToolCapacityEvent[] = [];
      const cancel = vi.spyOn(context.repo, "cancel");
      const start = vi.spyOn(context.repo, "start");
      const dispatch = composeToolCapacity(original, (raw) => raw, context, {
        registry,
        ...(mode === "prazo" ? { deadlineMs: Date.now() + 180 } : {}),
        ...(observed
          ? {
              observe(event) {
                events.push(event);
              },
            }
          : {}),
      });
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
          const validDispatch = (name: string, submitted: Request["args"]) => {
            const run = AsyncLocalStorage.snapshot();
            const copied = structuredClone(submitted);
            continuation.resolve(() =>
              run(async () => {
                const delivery = registry.dispatch(name, copied);
                await expect(registry.dispatch(name, copied)).resolves.toBe(
                  toolError("Unknown tool: local"),
                );
                return delivery;
              }),
            );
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
      type Job = {
        name: string;
        args: Readonly<Record<string, unknown>>;
      };
      const registry = new ToolRegistry();
      const started = pending<undefined>();
      const resume = pending<undefined>();
      const formatted = pending<string>();
      const abort = new AbortController();
      const waitingRefusal = pending<Job>();
      const refusalConsumer = waitingRefusal.promise.then(async ({ name, args }) => {
        await resume.promise;
        return registry.dispatch(name, structuredClone(args));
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
        waitingRefusal.resolve({ name, args });
        started.resolve(undefined);
        const output = "adaptado:" + (await refusalConsumer);
        formatted.resolve(output);
        return output;
      };
      const refused = composeToolCapacity(adapter, (raw) => raw, context, guard);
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
      const base = vi.fn(async (name: string, args: Readonly<Record<string, unknown>>) => {
        const response = await registry.dispatch(name, args);
        return name === "ausente" ? `host:${JSON.stringify(args)}:${response}` : "host:" + response;
      });
      const start = vi.spyOn(context.repo, "start");
      const cancel = vi.spyOn(context.repo, "cancel");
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
      await expect(dispatch("ausente", business)).resolves.toBe(
        `host:${JSON.stringify(business)}:${toolError("Unknown tool: ausente")}`,
      );
      const args = base.mock.calls[0]?.[1];
      if (args === undefined) throw new Error("o adaptador não recebeu os dados da recusa");
      const markers = Reflect.ownKeys(args).filter((key) => !Object.hasOwn(business, key));
      expect(markers).toHaveLength(1);
      const marker = markers[0];
      if (typeof marker !== "string") throw new Error("vínculo ausente");
      expect(base).toHaveBeenCalledExactlyOnceWith("ausente", { ...business, [marker]: null });
      expect(base.mock.calls[0]).toHaveLength(2);
      expect(Object.hasOwn(business, marker)).toBe(false);
      expect(Object.getOwnPropertyDescriptor(args, marker)).toMatchObject({
        enumerable: true,
        value: null,
      });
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
      await expect(registry.dispatch("ausente", copied)).resolves.toBe(
        toolError("Unknown tool: ausente"),
      );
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
      expect(JSON.stringify(events)).not.toContain(marker);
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
    const dispatch = withToolCapacity(base, context, registry);
    await expect(dispatch("ausente", business)).resolves.toBe(
      toolError(`host:${JSON.stringify(business)}:${toolError("Unknown tool: ausente")}`),
    );
  });

  it("mantém um aviso que reflete os dados livre do marcador", async () => {
    const { context } = getState();
    const registry = new ToolRegistry();
    const base = async (name: string, args: Readonly<Record<string, unknown>>) => {
      const refusal = await registry.dispatch(name, args);
      return `host ${Object.keys(args).join(" ")}: ${refusal}`;
    };
    const dispatch = withToolCapacity(base, context, registry);
    await expect(dispatch("ausente", { texto: "aviso" })).resolves.toBe(
      toolError("Unknown tool: ausente"),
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
