import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi } from "vitest";

import type { CapacityContext } from "../../../src/orchestration/capacity-action.js";
import {
  composeToolCapacity,
  type ToolCapacityEvent,
  withToolCapacity,
} from "../../../src/tools/capacity.js";
import { toolError } from "../../../src/tools/envelope.js";
import { ToolRegistry } from "../../../src/tools/registry.js";

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const wait = 50;
const cases = [
  { when: "antes", elapsed: wait - 1, terminal: "failed" },
  { when: "no limite", elapsed: wait, terminal: "denied" },
  { when: "depois", elapsed: wait + 1, terminal: "denied" },
  { when: "com timer", elapsed: wait, terminal: "denied" },
  { when: "após cancelar a tempo", elapsed: wait + 1, terminal: "cancelled" },
  { when: "com baixa falha", elapsed: wait + 1, terminal: "uncertain" },
] as const;

export function testDeadlineOnReturn(
  getState: () => {
    context: CapacityContext;
    phases: () => unknown[];
  },
): void {
  it.each(
    cases.flatMap((scenario) =>
      (["direct", "queue"] as const).flatMap((delivery) =>
        (["formato", "camada"] as const).flatMap((stage) =>
          [false, true].map((observed) => ({ ...scenario, delivery, stage, observed })),
        ),
      ),
    ),
  )(
    "arbitra prazo na falha $when de $stage em $delivery com observação $observed",
    async ({ when, elapsed, terminal, delivery, stage, observed }) => {
      const { context, phases } = getState();
      const now = Date.now();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
      const error = new Error("detalhe privado do host");
      const ready = barrier();
      const release = barrier();
      const abort = new AbortController();
      const authorize = vi.fn(() => true);
      const registry = new ToolRegistry();
      const nextEffect = vi.fn(() => {
        expect(phases()).toEqual(["active"]);
        return "feito";
      });
      registry.register({
        name: "segunda",
        toolset: "local",
        schema: { description: "", parameters: {} },
        handler: nextEffect,
      });
      const events: ToolCapacityEvent[] = [];
      const fail = async (): Promise<never> => {
        ready.resolve();
        await release.promise;
        throw error;
      };
      const format = vi.fn(() =>
        stage === "formato" ? fail() : Promise.resolve(toolError("recusa do host")),
      );
      const executor = vi.fn(registry.dispatch.bind(registry));
      const cancel = vi.spyOn(context.repo, "cancel");
      const start = vi.spyOn(context.repo, "start");
      if (terminal === "uncertain") cancel.mockReturnValue(false);

      const dispatch = composeToolCapacity(
        delivery === "direct" ? format : executor,
        (raw) => async (name, args) => {
          const reply = await raw(name, args);
          return stage === "camada" ? fail() : reply;
        },
        context,
        {
          registry,
          refusal: delivery === "direct" ? { mode: delivery } : { mode: delivery, format },
          deadlineMs: now + wait,
          canStart: authorize,
          ...(observed ? { observe: (event: ToolCapacityEvent) => void events.push(event) } : {}),
        },
      );
      const outcome = dispatch("ausente", { caminho: "privado" }, { signal: abort.signal }).catch(
        (failure: unknown) => failure,
      );
      let next: Promise<unknown> | undefined;
      try {
        const waiting = await Promise.race([
          ready.promise.then(() => true),
          outcome.then(() => false),
        ]);
        expect(waiting).toBe(true);
        const checks = authorize.mock.calls.length;
        if (terminal !== "uncertain") {
          next = withToolCapacity(
            executor,
            context,
            registry,
          )("segunda", {}).catch((failure: unknown) => failure);
          expect(phases()).toEqual(["reserved", "queued"]);
        }
        if (terminal === "cancelled") abort.abort();
        clock.mockReturnValue(now + elapsed);
        if (when === "com timer") await vi.advanceTimersByTimeAsync(wait);
        if (when === "com timer" || terminal === "cancelled") {
          expect(String(await outcome)).toBe(
            terminal === "cancelled"
              ? "AbortError: CAPACITY_CANCELLED"
              : "Error: CAPACITY_DEADLINE",
          );
          expect(await next).toBe("feito");
          expect(cancel).toHaveBeenCalledTimes(1);
          expect(warning).not.toHaveBeenCalled();
        }
        release.resolve();
        if (terminal === "failed") expect(await outcome).toBe(error);
        if (terminal === "denied") expect(String(await outcome)).toBe("Error: CAPACITY_DEADLINE");
        if (terminal === "uncertain") {
          expect(String(await outcome)).toBe("Error: CAPACITY_CLEANUP_FAILED");
        } else {
          expect(await next).toBe("feito");
        }
        expect(authorize).toHaveBeenCalledTimes(checks);
      } finally {
        release.resolve();
        await Promise.all([outcome, next]);
        vi.useRealTimers();
        await nextTurn();
      }
      expect(format).toHaveBeenCalledTimes(1);
      expect(executor.mock.calls.map(([name]) => name)).toEqual(
        terminal === "uncertain" ? [] : ["segunda"],
      );
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(terminal === "uncertain" ? 0 : 1);
      expect(phases()).toEqual(terminal === "uncertain" ? ["reserved"] : []);
      expect(warning.mock.calls).toEqual(
        terminal === "failed" ? [] : [["CAPACITY_PREFLIGHT_FAILED"]],
      );
      expect(
        events.map((event) => (event.phase === "finished" ? event.outcome : event.phase)),
      ).toEqual(observed ? ["queued", "reserved", terminal] : []);
      expect(JSON.stringify(events)).not.toContain("privado");
    },
  );

  it.each([false, true])(
    "preserva a falha da ação iniciada antes do prazo (%s)",
    async (observed) => {
      const { context, phases } = getState();
      const now = Date.now();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
      const entered = barrier();
      const release = barrier();
      const error = new Error("falha do executor");
      const events: ToolCapacityEvent[] = [];
      const cancel = vi.spyOn(context.repo, "cancel");
      const complete = vi.spyOn(context.repo, "complete");
      const execute = vi.fn(async () => {
        entered.resolve();
        await release.promise;
        throw error;
      });
      const dispatch = composeToolCapacity(execute, (raw) => raw, context, {
        deadlineMs: now + wait,
        ...(observed ? { observe: (event: ToolCapacityEvent) => void events.push(event) } : {}),
      });
      const outcome = dispatch("local", {}).catch((failure: unknown) => failure);
      try {
        await entered.promise;
        clock.mockReturnValue(now + wait + 1);
        await vi.advanceTimersByTimeAsync(wait);
        expect(phases()).toEqual(["active"]);
        expect(complete).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        await outcome;
        vi.useRealTimers();
      }
      expect(await outcome).toBe(error);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(cancel).not.toHaveBeenCalled();
      expect(complete).toHaveBeenCalledTimes(1);
      expect(phases()).toEqual([]);
      expect(warning).not.toHaveBeenCalled();
      await nextTurn();
      expect(
        events.map((event) => (event.phase === "finished" ? event.outcome : event.phase)),
      ).toEqual(observed ? ["queued", "reserved", "entered", "failed"] : []);
    },
  );
}
