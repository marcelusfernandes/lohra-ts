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
type Delivery = "direta" | "fila" | "cópia" | "spread";

export function testAsyncRefusal(
  getState: () => {
    context: CapacityContext;
    phases: () => unknown[];
  },
): void {
  it.each(
    (["ausente", "geração", "cancelamento", "prazo"] as const).flatMap((mode) =>
      [false, true].flatMap((observed) =>
        (["direta", "fila", "cópia", "spread"] as const).map((delivery) => ({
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
