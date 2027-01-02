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

const deferredModes = [
  "encaminhado",
  "depois do formato",
  "externo",
  "ambos",
  "prazo",
  "prazo no retorno",
  "normal",
  "baixa falha",
  "falha tardia",
] as const;

export function testForwardedSignal(
  getState: () => { context: CapacityContext; phases: () => unknown[] },
): void {
  it.each(
    [...deferredModes, "já cancelado"].flatMap((mode) =>
      (["direct", "queue"] as const).flatMap((delivery) =>
        [false, true].map((observed) => ({ mode, delivery, observed })),
      ),
    ),
  )("arbitra $mode com $delivery e observação $observed", async ({ mode, delivery, observed }) => {
    const { context, phases } = getState();
    const registry = new ToolRegistry();
    const events: ToolCapacityEvent[] = [];
    const outer = new AbortController();
    const forwarded = new AbortController();
    const formatting = barrier();
    const releaseFormat = barrier();
    const formatted = barrier();
    const releaseReply = barrier();
    const handler = vi.fn(() => {
      expect(phases()).toEqual(["active"]);
      return "feito";
    });
    registry.register({
      name: "segunda",
      toolset: "local",
      schema: { description: "", parameters: {} },
      handler,
    });
    const lookup = registry.dispatch.bind(registry);
    const format = vi.fn(async () => {
      formatting.resolve();
      await releaseFormat.promise;
      if (mode === "falha tardia") throw new Error("detalhe privado");
      return toolError("recusa do host");
    });
    const executor = vi.fn(lookup);
    const cancel = vi.spyOn(context.repo, "cancel");
    if (mode === "baixa falha") cancel.mockReturnValue(false);
    const start = vi.spyOn(context.repo, "start");
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const deadlineMs = Date.now() + (mode === "prazo no retorno" ? 30_000 : 225);
    const configured = composeToolCapacity(
      delivery === "direct" ? format : executor,
      (raw) => (name, args) => raw(name, args, { signal: forwarded.signal }),
      context,
      {
        registry,
        refusal: delivery === "direct" ? { mode: delivery } : { mode: delivery, format },
        ...(mode === "prazo" || mode === "prazo no retorno" ? { deadlineMs } : {}),
        ...(observed ? { observe: (event: ToolCapacityEvent) => void events.push(event) } : {}),
      },
    );
    const dispatch = composeToolCapacity(configured, (raw) => async (name, args, kwargs) => {
      const result = await raw(name, args, kwargs);
      formatted.resolve();
      await releaseReply.promise;
      return result;
    });
    if (mode === "já cancelado") forwarded.abort();
    const first = dispatch("ausente", { texto: "privado" }, { signal: outer.signal }).catch(
      (error: unknown) => error,
    );
    let next: Promise<unknown> | undefined;
    try {
      if (mode !== "já cancelado") await formatting.promise;
      if (mode === "depois do formato" || mode === "prazo no retorno") {
        releaseFormat.resolve();
        await formatted.promise;
      }
      if (mode === "baixa falha") {
        forwarded.abort(new Error("privado"));
        await vi.waitFor(
          () => {
            expect(cancel).toHaveBeenCalledTimes(1);
          },
          { timeout: 400 },
        );
        expect(phases()).toEqual(["reserved"]);
        expect(String(await first)).toBe("AbortError: CAPACITY_CANCELLED");
        expect(warning).toHaveBeenCalledExactlyOnceWith("CAPACITY_CLEANUP_FAILED");
      } else {
        next = withToolCapacity(
          executor,
          context,
          registry,
        )("segunda", {}).catch((error: unknown) => error);
        if (mode !== "já cancelado") expect(phases()).toEqual(["reserved", "queued"]);
        if (
          mode !== "externo" &&
          mode !== "prazo" &&
          mode !== "prazo no retorno" &&
          mode !== "normal"
        ) {
          forwarded.abort(new Error("privado"));
        }
        if (mode === "externo" || mode === "ambos") outer.abort();
        if (mode === "prazo no retorno") vi.spyOn(Date, "now").mockReturnValue(deadlineMs);
        if (mode === "normal" || mode === "prazo no retorno") {
          releaseFormat.resolve();
          releaseReply.resolve();
        }
        await vi.waitFor(
          () => {
            expect(handler).toHaveBeenCalledTimes(1);
          },
          { timeout: 400 },
        );
        const expected =
          mode === "normal"
            ? toolError("recusa do host")
            : mode === "prazo" || mode === "prazo no retorno"
              ? "Error: CAPACITY_DEADLINE"
              : "AbortError: CAPACITY_CANCELLED";
        expect(String(await first)).toBe(expected);
        expect(await next).toBe("feito");
      }
    } finally {
      releaseFormat.resolve();
      releaseReply.resolve();
      await Promise.all([first, next]);
      await nextTurn();
    }
    expect(format).toHaveBeenCalledTimes(mode === "já cancelado" ? 0 : 1);
    expect(executor.mock.calls.map(([name]) => name)).toEqual(
      mode === "baixa falha" ? [] : ["segunda"],
    );
    expect(start).toHaveBeenCalledTimes(mode === "baixa falha" ? 0 : 1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(phases()).toEqual(mode === "baixa falha" ? ["reserved"] : []);
    if (mode === "falha tardia")
      expect(warning).toHaveBeenCalledExactlyOnceWith("CAPACITY_PREFLIGHT_FAILED");
    else if (mode !== "baixa falha") expect(warning).not.toHaveBeenCalled();
    const result =
      mode === "baixa falha"
        ? "uncertain"
        : mode === "normal" || mode === "prazo" || mode === "prazo no retorno"
          ? "denied"
          : "cancelled";
    expect(
      events.map((event) => (event.phase === "finished" ? event.outcome : event.phase)),
    ).toEqual(observed ? ["queued", "reserved", result] : []);
    expect(JSON.stringify(events)).not.toContain("privado");
  });

  it.each([false, true])("a vaga ativa sobrevive ao sinal encaminhado (%s)", async (observed) => {
    const { context, phases } = getState();
    const forwarded = new AbortController();
    const running = barrier();
    const release = barrier();
    const events: ToolCapacityEvent[] = [];
    const cancel = vi.spyOn(context.repo, "cancel");
    const complete = vi.spyOn(context.repo, "complete");
    const execute = vi.fn(async () => {
      running.resolve();
      await release.promise;
      return "feito";
    });
    const composed = composeToolCapacity(
      execute,
      (raw) => (name, args) => raw(name, args, { signal: forwarded.signal }),
      context,
      observed ? { observe: (event) => void events.push(event) } : {},
    );
    const dispatch = composeToolCapacity(composed, (raw) => raw);
    const first = dispatch("local", {});
    await running.promise;
    try {
      forwarded.abort();
      await nextTurn();
      expect(phases()).toEqual(["active"]);
      expect(cancel).not.toHaveBeenCalled();
      expect(complete).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await expect(first).resolves.toBe("feito");
    }
    expect(execute).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(phases()).toEqual([]);
    await nextTurn();
    expect(
      events.map((event) => (event.phase === "finished" ? event.outcome : event.phase)),
    ).toEqual(observed ? ["queued", "reserved", "entered", "succeeded"] : []);
  });
}
