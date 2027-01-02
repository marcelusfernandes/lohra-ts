import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";

import { CommandShutdown } from "../../../src/commands/command-shutdown.js";
import { runCapacityAction } from "../../../src/orchestration/capacity-action.js";
import { barrier, profile } from "./http.js";

export function capacityShutdownChecks(): void {
  it.each(["público", "privado", "sem observador"] as const)(
    "conserva a rejeição física quando a retenção no banco também falha (%s)",
    async (mode) => {
      const f = profile();
      const shutdown = new CommandShutdown(mode === "público");
      const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
      const uncertain = vi.spyOn(f.repo, "uncertain").mockImplementationOnce(() => {
        throw new Error("falha privada do banco");
      });
      const release = vi.fn();
      const database = vi.fn();
      shutdown.defer("release", release);
      shutdown.defer("database", database);
      const logical = new Error("operação privada");
      const context = {
        ...f.context,
        ...(mode === "sem observador" ? {} : { trackSettlement: shutdown.trackCapacity }),
      };
      try {
        const run = shutdown.run(
          () =>
            runCapacityAction(context, "http", (track) => {
              track(Promise.reject(new Error("confirmação privada")));
              return Promise.reject(logical);
            }),
          () => "fim",
        );
        if (mode === "público") {
          await expect(run).rejects.toThrow(
            "shutdown failed (operation, capacity, CAPACITY_CLEANUP_UNCONFIRMED, CAPACITY_CLEANUP_FAILED)",
          );
          await expect(run).rejects.not.toThrow(/privad/u);
        } else if (mode === "privado") {
          await expect(run).rejects.toMatchObject({
            cause: logical,
            errors: [
              logical,
              expect.objectContaining({ message: "CAPACITY_CLEANUP_UNCONFIRMED" }),
              expect.objectContaining({ message: "CAPACITY_CLEANUP_FAILED" }),
            ],
          });
        } else {
          await expect(run).rejects.toBe(logical);
          expect(warning.mock.calls).toEqual([
            ["CAPACITY_CLEANUP_UNCONFIRMED"],
            ["CAPACITY_CLEANUP_FAILED"],
          ]);
        }
        expect(uncertain).toHaveBeenCalledOnce();
        expect(uncertain).toHaveBeenCalledBefore(release);
        expect(release).toHaveBeenCalledBefore(database);
        expect(f.phases()).toEqual(["active"]);
      } finally {
        warning.mockRestore();
        f.close();
      }
    },
  );

  it.each(["público", "privado", "sem observador"] as const)(
    "conserva o veto durante a fila e informa a falha da retirada (%s)",
    async (mode) => {
      const f = profile();
      const shutdown = new CommandShutdown(mode === "público");
      const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
      vi.spyOn(f.repo, "reserve").mockReturnValue(false);
      const cancel = vi.spyOn(f.repo, "cancelQueued").mockImplementationOnce(() => {
        throw new Error("fila privada");
      });
      const send = vi.fn(() => Promise.resolve("envio indevido"));
      const released = vi.fn();
      shutdown.defer("release", released);
      const canStart = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
      const context = {
        ...f.context,
        canStart,
        wait: { attempts: 2, intervalMs: 1 },
        ...(mode === "sem observador" ? {} : { trackSettlement: shutdown.trackCapacity }),
      };
      let logical: unknown;
      try {
        const run = shutdown.run(
          () =>
            runCapacityAction(context, "http", send).catch((error: unknown) => {
              logical = error;
              throw error;
            }),
          () => "fim",
        );
        if (mode === "público")
          await expect(run).rejects.toThrow(
            "shutdown failed (operation, capacity, CAPACITY_CLEANUP_FAILED)",
          );
        else if (mode === "privado")
          await expect(run).rejects.toMatchObject({
            errors: [
              expect.objectContaining({ message: "CAPACITY_DENIED" }),
              expect.objectContaining({ message: "CAPACITY_CLEANUP_FAILED" }),
            ],
          });
        else {
          await expect(run).rejects.toThrow("CAPACITY_DENIED");
          expect(warning.mock.calls).toEqual([["CAPACITY_CLEANUP_FAILED"]]);
        }
        expect(logical).toMatchObject({ message: "CAPACITY_DENIED" });
        expect(send).not.toHaveBeenCalled();
        expect(cancel).toHaveBeenCalledOnce();
        expect(cancel).toHaveBeenCalledBefore(released);
        expect(f.phases()).toEqual(["queued"]);
      } finally {
        warning.mockRestore();
        f.close();
      }
    },
  );

  it("classifica uma rejeição arbitrária da etapa como falha genérica, sem confiar em texto", async () => {
    const shutdown = new CommandShutdown();
    const impostor = new Error("CAPACITY_CLEANUP_UNCONFIRMED", {
      cause: new Error("segredo arbitrário"),
    });
    const run = shutdown.run(
      () => {
        shutdown.trackCapacity(Promise.reject(impostor));
        return Promise.resolve("fim");
      },
      (value) => value,
    );
    await expect(run).rejects.toMatchObject({ message: "CAPACITY_CLEANUP_FAILED" });
    await expect(run).rejects.not.toBe(impostor);
    expect(shutdown.diagnostic).toBe("shutdown failed (capacity, CAPACITY_CLEANUP_FAILED)");
  });
}

const waitingScenarios = [
  ["aborto", "CAPACITY_CANCELLED", true],
  ["prazo", "CAPACITY_DEADLINE", true],
  ["esgotamento com erro", "CAPACITY_WAIT_EXHAUSTED", true],
  ["esgotamento sem alteração", "CAPACITY_WAIT_EXHAUSTED", false],
] as const;

export function capacityExitControls(): void {
  for (const observed of [false, true]) {
    it.each(waitingScenarios)(
      "preserva %s e o resultado da retirada da fila, observador = " + String(observed),
      async (scenario, code, cleanupFails) => {
        const f = profile();
        const abort = new AbortController();
        const clock = vi.spyOn(Date, "now");
        const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
        const originalCancel = f.repo.cancelQueued.bind(f.repo);
        vi.spyOn(f.repo, "reserve").mockImplementationOnce((ticket) => {
          if (scenario === "aborto") abort.abort();
          if (scenario === "prazo") clock.mockReturnValue(300);
          if (!cleanupFails) originalCancel(ticket);
          return false;
        });
        const cancel = vi.spyOn(f.repo, "cancelQueued");
        if (cleanupFails)
          cancel.mockImplementationOnce(() => {
            throw new Error("erro arbitrário da fila");
          });
        const settlements: Promise<unknown>[] = [];
        const send = vi.fn(() => Promise.resolve("envio indevido"));
        const context = {
          ...f.context,
          wait: { attempts: 1, intervalMs: 1 },
          signal: abort.signal,
          ...(scenario === "prazo" ? { deadlineMs: 200 } : {}),
          ...(observed
            ? {
                trackSettlement: (settlement: Promise<void>) => {
                  settlements.push(settlement.catch((error: unknown) => error));
                },
              }
            : {}),
        };
        clock.mockReturnValue(100);
        try {
          await expect(runCapacityAction(context, "http", send)).rejects.toMatchObject({
            message: code,
            name: scenario === "aborto" ? "AbortError" : "Error",
          });
          expect(send).not.toHaveBeenCalled();
          expect(cancel).toHaveBeenCalledOnce();
          expect(f.phases()).toEqual(cleanupFails ? ["queued"] : []);
          if (observed)
            expect(await Promise.all(settlements)).toEqual([
              cleanupFails
                ? expect.objectContaining({ message: "CAPACITY_CLEANUP_FAILED" })
                : undefined,
            ]);
          expect(warning.mock.calls).toEqual(
            cleanupFails && !observed ? [["CAPACITY_CLEANUP_FAILED"]] : [],
          );
        } finally {
          clock.mockRestore();
          warning.mockRestore();
          f.close();
        }
      },
    );

    it.each([false, true])(
      "preserva início recusado e baixa normal, início = %s, observador = " + String(observed),
      async (start) => {
        const f = profile();
        const shutdown = new CommandShutdown();
        if (!start) vi.spyOn(f.repo, "start").mockReturnValueOnce(false);
        const context = {
          ...f.context,
          ...(observed ? { trackSettlement: shutdown.trackCapacity } : {}),
        };
        const send = vi.fn((track: (cleanup: Promise<void>) => void) => {
          track(Promise.resolve());
          return Promise.resolve("resposta");
        });
        try {
          const run = shutdown.run(
            () => runCapacityAction(context, "http", send),
            (value) => value,
          );
          if (start) await expect(run).resolves.toBe("resposta");
          else await expect(run).rejects.toThrow("CAPACITY_START_REFUSED");
          await vi.waitFor(() => {
            expect(f.phases()).toEqual([]);
          });
          expect(send).toHaveBeenCalledTimes(start ? 1 : 0);
          expect(shutdown.failed).toBe(false);
        } finally {
          f.close();
        }
      },
    );
  }

  it("não confunde falha arbitrária da reserva com falha ao retirar da fila", async () => {
    const f = profile();
    const shutdown = new CommandShutdown();
    vi.spyOn(f.repo, "reserve").mockImplementationOnce(() => {
      throw new AggregateError(
        [new Error("CAPACITY_DENIED"), new Error("mensagem privada")],
        "CAPACITY_WAIT_CLEANUP_FAILED",
      );
    });
    const send = vi.fn(() => Promise.resolve("envio indevido"));
    try {
      const run = shutdown.run(
        () =>
          runCapacityAction(
            { ...f.context, trackSettlement: shutdown.trackCapacity },
            "http",
            send,
          ),
        (value) => value,
      );
      await expect(run).rejects.toThrow("CAPACITY_COORDINATOR_FAILED");
      expect(send).not.toHaveBeenCalled();
      expect(shutdown.failed).toBe(false);
      expect(f.phases()).toEqual([]);
    } finally {
      f.close();
    }
  });
}

const lateScenarios = ["juntas", "uma no prazo", "separadas"] as const;
const lateUnconfirmed = ["shutdown failed after deadline: capacity (CAPACITY_CLEANUP_UNCONFIRMED)"];
const lateWriteFailure = ["shutdown failed after deadline: capacity (CAPACITY_CLEANUP_FAILED)"];

export function lateCapacityWarnings(): void {
  for (const publicErrors of [false, true]) {
    it.each(lateScenarios)(
      "avisa ao conhecer cada causa tardia (%s), saída pública = " + String(publicErrors),
      async (scenario) => {
        const f = profile();
        const shutdown = new CommandShutdown(publicErrors);
        const confirmation = barrier();
        const other = barrier();
        const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const uncertain = vi.spyOn(f.repo, "uncertain").mockImplementationOnce(() => {
          throw new Error("mensagem privada do banco");
        });
        const release = vi.fn();
        const database = vi.fn();
        shutdown.defer("release", release);
        shutdown.defer("database", database);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const onTime = vi.fn();
        const unexpectedFailure = () => Promise.reject(new Error("outro conteúdo privado"));
        const result = shutdown
          .run(
            () =>
              runCapacityAction(
                { ...f.context, trackSettlement: shutdown.trackCapacity },
                "http",
                (track) => {
                  track(
                    confirmation.promise.then(() => {
                      throw new Error("conteúdo privado do provedor");
                    }),
                  );
                  shutdown.trackCapacity(other.promise);
                  if (scenario === "uma no prazo") shutdown.trackCapacity(unexpectedFailure());
                  return Promise.resolve("resposta");
                },
              ),
            onTime,
          )
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        const returned = vi.fn();
        void result.then(returned);
        try {
          await vi.advanceTimersByTimeAsync(29_999);
          expect(returned).not.toHaveBeenCalled();
          expect(warning).not.toHaveBeenCalled();
          expect(f.phases()).toEqual(["active"]);

          await vi.advanceTimersByTimeAsync(1);
          const timeout = await result;
          const early = scenario === "uma no prazo" ? ", CAPACITY_CLEANUP_FAILED" : "";
          const diagnostic = "shutdown failed (deadline, capacity" + early + ")";
          expect(shutdown.diagnostic).toBe(diagnostic);
          expect(timeout).toBeInstanceOf(Error);
          expect(uncertain).not.toHaveBeenCalled();
          expect(release).not.toHaveBeenCalled();
          expect(database).not.toHaveBeenCalled();
          expect(onTime).not.toHaveBeenCalled();

          if (scenario === "separadas") {
            shutdown.trackCapacity(unexpectedFailure());
            await setImmediate();
            expect(warning.mock.calls).toEqual([lateWriteFailure]);
          }
          confirmation.release();
          await setImmediate();
          expect(uncertain).toHaveBeenCalledOnce();
          const expected =
            scenario === "juntas"
              ? [lateUnconfirmed, lateWriteFailure]
              : scenario === "separadas"
                ? [lateWriteFailure, lateUnconfirmed]
                : [lateUnconfirmed];
          expect(warning.mock.calls).toEqual(expected);
          expect(release).not.toHaveBeenCalled();
          expect(database).not.toHaveBeenCalled();
          expect(f.phases()).toEqual(["active"]);

          shutdown.trackCapacity(unexpectedFailure());
          other.release();
          await setImmediate();
          expect(warning.mock.calls).toEqual(expected);
          expect(release).toHaveBeenCalledOnce();
          expect(release).toHaveBeenCalledBefore(database);
          expect(database).toHaveBeenCalledOnce();
          expect(f.phases()).toEqual(["active"]);
        } finally {
          confirmation.release();
          other.release();
          await setImmediate();
          vi.useRealTimers();
          warning.mockRestore();
          f.close();
        }
      },
    );
  }
}
