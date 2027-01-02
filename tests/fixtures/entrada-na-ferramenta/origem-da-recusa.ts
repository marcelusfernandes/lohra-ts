import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi } from "vitest";

import {
  checkCapacity,
  runToolCapacityAction,
  type CapacityContext,
} from "../../../src/orchestration/capacity-action.js";
import {
  composeToolCapacity,
  type ToolCapacityEvent,
  withToolCapacity,
} from "../../../src/tools/capacity.js";
import { ToolRegistry } from "../../../src/tools/registry.js";

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const errors = [
  { source: "coordenador", message: "CAPACITY_COORDINATOR_FAILED" },
  { source: "prazo", message: "CAPACITY_DEADLINE" },
  { source: "cancelamento", message: "CAPACITY_CANCELLED" },
  { source: "outro ingresso", message: "CAPACITY_ENTRY_REFUSED" },
  { source: "próprio ingresso", message: "CAPACITY_ENTRY_REFUSED" },
] as const;

const cutoff = 50;

export function testRefusalOrigin(
  getState: () => {
    context: CapacityContext;
    phases: () => unknown[];
  },
): void {
  it.each(
    (["antes", "relógio", "timer", "sinal"] as const).flatMap((when) =>
      errors
        .filter(({ source }) => when !== "antes" || source !== "próprio ingresso")
        .flatMap(({ source, message }) =>
          (["direct", "queue"] as const).flatMap((mode) =>
            [false, true].map((observed) => ({ when, source, message, mode, observed })),
          ),
        ),
    ),
  )(
    "distingue $source $when no modo $mode com observação $observed",
    async ({ when, source, message, mode, observed }) => {
      const { context, phases } = getState();
      const now = Date.now();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
      const release = barrier();
      const ready = barrier();
      const sign = new AbortController();
      const registry = new ToolRegistry();
      const events: ToolCapacityEvent[] = [];
      const own = source === "próprio ingresso";
      const cancel = vi.spyOn(context.repo, "cancel");
      const start = vi.spyOn(context.repo, "start");
      const effect = vi.fn(() => {
        expect(phases()).toEqual(["active"]);
        return "feito";
      });
      registry.register({
        name: "segunda",
        toolset: "local",
        schema: { description: "", parameters: {} },
        handler: effect,
      });

      let sourceError: unknown;
      let forwardedError: unknown;
      const format = vi.fn(async () => {
        ready.resolve();
        await release.promise;
        try {
          switch (source) {
            case "coordenador":
              checkCapacity({
                ...context,
                canStart() {
                  throw new Error("detalhe privado");
                },
              });
              break;
            case "prazo":
              checkCapacity({ ...context, deadlineMs: 0 });
              break;
            case "cancelamento":
              checkCapacity({ ...context, signal: AbortSignal.abort("privado") });
              break;
            case "outro ingresso":
              await runToolCapacityAction(context, true, async (enter) => {
                const guard = { signal: undefined, refusal: () => undefined };
                const local = () => Promise.resolve("check");
                await enter(local, guard);
                return enter(local, guard);
              });
              break;
            case "próprio ingresso":
              break;
          }
        } catch (error) {
          sourceError = error;
          throw error;
        }
        throw new Error("esperava erro da verificação");
      });
      const execute = vi.fn(registry.dispatch.bind(registry));
      const configured = composeToolCapacity(
        mode === "direct" ? format : execute,
        (raw) => async (name, args, kwargs) => {
          if (own) {
            ready.resolve();
            await release.promise;
          }
          return raw(name, args, kwargs);
        },
        context,
        {
          registry,
          refusal: mode === "direct" ? { mode } : { mode, format },
          deadlineMs: now + cutoff,
          ...(observed ? { observe: (event: ToolCapacityEvent) => void events.push(event) } : {}),
        },
      );
      const dispatch = composeToolCapacity(configured, (raw) => async (name, args, kwargs) => {
        try {
          return await raw(name, args, kwargs);
        } catch (error) {
          forwardedError = error;
          throw error;
        }
      });
      const first = dispatch("ausente", { texto: "privado" }, { signal: sign.signal }).catch(
        (error: unknown) => error,
      );
      let next: Promise<unknown> | undefined;
      try {
        expect(await Promise.race([ready.promise.then(() => true), first.then(() => false)])).toBe(
          true,
        );
        next = withToolCapacity(
          execute,
          context,
          registry,
        )("segunda", {}).catch((error: unknown) => error);
        expect(phases()).toEqual(["reserved", "queued"]);
        if (when === "sinal") sign.abort();
        if (when === "relógio" || when === "timer") clock.mockReturnValue(now + cutoff + 1);
        if (when === "timer") await vi.advanceTimersByTimeAsync(cutoff);
        if (when === "timer" || when === "sinal") {
          expect(await next).toBe("feito");
          expect(cancel).toHaveBeenCalledTimes(1);
          expect(warning).not.toHaveBeenCalled();
        }
        release.resolve();
        const expected =
          when === "antes"
            ? message
            : when === "sinal"
              ? "CAPACITY_CANCELLED"
              : "CAPACITY_DEADLINE";
        expect(await first).toMatchObject({ message: expected });
        if (when === "antes") expect(await first).toBe(sourceError);
        expect(await next).toBe("feito");
      } finally {
        release.resolve();
        await Promise.all([first, next]);
        vi.useRealTimers();
        await nextTurn();
      }
      expect(forwardedError).toMatchObject({
        message: own && when === "relógio" ? "CAPACITY_DEADLINE" : message,
      });
      if (!own) expect(forwardedError).toBe(sourceError);
      expect(format).toHaveBeenCalledTimes(own ? 0 : 1);
      expect(execute.mock.calls.map(([name]) => name)).toEqual(["segunda"]);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(1);
      expect(effect).toHaveBeenCalledTimes(1);
      expect(phases()).toEqual([]);
      expect(warning.mock.calls).toEqual(
        own || when === "antes" ? [] : [["CAPACITY_PREFLIGHT_FAILED"]],
      );
      const ending =
        when === "sinal" || (when === "antes" && source === "cancelamento")
          ? "cancelled"
          : when === "antes" && source === "coordenador"
            ? "failed"
            : "denied";
      expect(
        events.map((event) => (event.phase === "finished" ? event.outcome : event.phase)),
      ).toEqual(observed ? ["queued", "reserved", ending] : []);
      expect(JSON.stringify(events)).not.toContain("privado");
    },
  );
}
