import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { openStateDatabase } from "../src/state/index.js";
import { previewResume } from "../src/workflow/cache-preview.js";
import { productionOwnershipStore } from "../src/workflow/ownership-store.js";
import { RUN_LEASE_TTL, WorkflowService } from "../src/workflow/service.js";
import type { ChildResult } from "../src/workflow/runtime.js";
import { spec, withLeafSandbox } from "./workflow-service-durability.fixture.js";

const runId = "retomada";
const holder = "operador";
const startTime = 1_000;
const pulseDelay = RUN_LEASE_TTL / 3;
const cleanup: (() => void)[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0)) close();
});

function caughtLaunchError(start: () => unknown): unknown {
  try {
    start();
  } catch (error) {
    return error;
  }
  throw new Error("a retomada deveria falhar");
}

function setup() {
  const homeRoot = mkdtempSync(join(tmpdir(), "lohra-liberar-posse-"));
  const path = join(homeRoot, "estado.db");
  const connection = openStateDatabase(path);
  const observerConnection = openStateDatabase(path);
  cleanup.push(() => {
    observerConnection.close();
    connection.close();
    rmSync(homeRoot, { recursive: true, force: true });
  });
  const clock = { now: startTime };
  const store = productionOwnershipStore(connection.database, { holder, now: () => clock.now });
  const observer = productionOwnershipStore(observerConnection.database, {
    holder: "outro-operador",
    now: () => clock.now,
  });
  const fence = observer.locks.acquireRunLease(runId, "origem", clock.now, RUN_LEASE_TTL);
  if (fence === null) throw new Error("a preparação precisa da posse");
  const own = { holder: "origem", fence, now: clock.now };
  expect(
    observer.repository.putRunState(runId, {
      ...own,
      name: "durable",
      owner: "origem",
      status: "paused",
      pauseReason: "token_budget_exhausted",
      pausePayloadJson: JSON.stringify({ attempts: 2 }),
      specJson: JSON.stringify(spec()),
      argsJson: '{"entrada":"preservada"}',
      tokenBudget: 100,
      tainted: false,
      progressJson: null,
      auditSegmentId: "segmento-anterior",
      updatedAt: clock.now,
    }),
  ).toBe(true);
  expect(observer.repository.putRunSpend(runId, 100, 5, 7, 0, 0, 0, own)).toBe(true);
  expect(observer.repository.putCacheCost(runId, "celula-anterior", 1, 3, 0, 0, 0, own)).toBe(true);
  expect(observer.locks.releaseRunLeaseAtFence(runId, own.holder, fence)).toBe(true);

  const activePulses = new Set<() => void>();
  const pulses: (() => void)[] = [];
  const cancelPulse = vi.fn();
  const warn = vi.fn();
  const runtime = withLeafSandbox({
    spawn: vi.fn(() => "folha"),
    collect: vi.fn((): ChildResult => ({
      status: "complete",
      output: "ok",
      usage: {
        inputTokens: 2,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      },
    })),
    cancel: vi.fn(),
    steer: vi.fn(),
  });
  const service = new WorkflowService({
    store,
    runtime,
    homeRoot,
    onWarning: warn,
    timerFactory: (delay, callback) => {
      expect(delay).toBe(pulseDelay);
      const fire = () => {
        activePulses.delete(fire);
        callback();
      };
      activePulses.add(fire);
      pulses.push(fire);
      return {
        cancel() {
          cancelPulse();
          activePulses.delete(fire);
        },
      };
    },
  });

  return {
    clock,
    store,
    observer,
    service,
    runtime,
    activePulses,
    pulses,
    cancelPulse,
    warn,
    start: (tokenBudget?: number) =>
      service.start(
        null,
        {},
        {
          resumeRunId: runId,
          ...(tokenBudget === undefined ? {} : { tokenBudget }),
        },
      ),
    preview: () => previewResume({ ...observer, runId, now: clock.now, tiers: {} }),
    snapshot: () => ({
      state: observer.repository.getRunState(runId),
      ledger: observer.repository.getRunSpend(runId),
      cacheCost: observer.repository.getCacheCost(runId, "celula-anterior"),
    }),
    lease: () =>
      observer.database
        .prepare("SELECT holder, expires_at FROM workflow_run_locks WHERE run_id = ?")
        .get(runId),
  };
}

describe("devolução da posse quando a leitura de consumo falha", () => {
  it.each(["getRunSpend", "cacheCostTotals"] as const)(
    "devolve a aquisição em %s, sem mudar o histórico nem despachar folha",
    (method) => {
      const h = setup();
      const before = h.snapshot();
      const cause = new Error(`falha de leitura em ${method}`);
      const read = vi.spyOn(h.store.repository, method).mockImplementation(() => {
        expect(h.lease()).toEqual({ holder, expires_at: startTime + RUN_LEASE_TTL });
        throw cause;
      });

      expect(caughtLaunchError(h.start)).toBe(cause);
      expect(read).toHaveBeenCalledTimes(1);
      expect(h.runtime.spawn).not.toHaveBeenCalled();
      expect(h.runtime.installedFences()).toEqual([]);
      expect(h.snapshot()).toEqual(before);
      expect(h.activePulses.size).toBe(0);
      expect(h.lease()).toBeUndefined();

      const next = h.observer.locks.acquireRunLease(
        runId,
        h.observer.holder,
        h.clock.now,
        RUN_LEASE_TTL,
      );
      expect(next).toBe(3);
      expect(h.observer.locks.releaseRunLeaseAtFence(runId, h.observer.holder, 3)).toBe(true);
      h.clock.now += pulseDelay;
      for (const fire of [...h.pulses]) fire();
      expect(h.lease()).toBeUndefined();
      expect(h.activePulses.size).toBe(0);
      expect(h.warn).not.toHaveBeenCalled();
    },
  );

  it("não devolve nem renova a nova aquisição de mesmo titular feita durante a leitura", () => {
    const h = setup();
    const cause = new Error("leitura interrompida após troca de posse");
    vi.spyOn(h.store.repository, "getRunSpend").mockImplementationOnce(() => {
      h.clock.now += RUN_LEASE_TTL + 1;
      expect(h.observer.locks.acquireRunLease(runId, holder, h.clock.now, RUN_LEASE_TTL)).toBe(3);
      const successor = h.lease();
      h.clock.now += pulseDelay;
      const [oldPulse] = h.pulses;
      if (oldPulse === undefined) throw new Error("a aquisição anterior precisa de um pulso");
      oldPulse();
      expect(h.lease()).toEqual(successor);
      throw cause;
    });

    expect(caughtLaunchError(h.start)).toBe(cause);
    const successor = h.lease();
    expect(successor).toEqual({ holder, expires_at: startTime + 2 * RUN_LEASE_TTL + 1 });
    h.clock.now += pulseDelay;
    for (const fire of [...h.pulses]) fire();
    expect(h.lease()).toEqual(successor);
    expect(h.observer.locks.runFenceOf(runId)).toBe(3);
    expect(h.runtime.spawn).not.toHaveBeenCalled();
    expect(h.activePulses.size).toBe(0);
    expect(h.warn).not.toHaveBeenCalled();
  });

  it("o pulso atrasado da tentativa recusada não consome o timer da retomada válida", async () => {
    const h = setup();
    const cause = new Error("falha temporária");
    vi.spyOn(h.store.repository, "getRunSpend").mockImplementationOnce(() => {
      throw cause;
    });
    expect(caughtLaunchError(h.start)).toBe(cause);
    const [oldPulse] = h.pulses;
    // Expirar o prazo antigo também permite comparar com a implementação original.
    h.clock.now += RUN_LEASE_TTL + 1;
    expect(h.start()).toEqual({ run_id: runId, status: "started" });
    const currentPulses = [...h.activePulses];
    expect(currentPulses).toHaveLength(1);
    const [currentPulse] = currentPulses;
    try {
      const acquired = h.lease();
      h.clock.now += pulseDelay;
      oldPulse?.();
      expect(h.lease()).toEqual(acquired);
      expect([...h.activePulses]).toEqual(currentPulses);
      currentPulse?.();
      expect(h.lease()).toEqual({ holder, expires_at: h.clock.now + RUN_LEASE_TTL });
      expect(h.activePulses.size).toBe(1);
    } finally {
      await expect(h.service.status(runId, true)).resolves.toMatchObject({ status: "complete" });
    }
    expect(h.runtime.spawn).toHaveBeenCalledTimes(1);
    expect(h.lease()).toBeUndefined();
    expect(h.activePulses.size).toBe(0);
  });

  it("registra erro ao cancelar o timer e ainda tenta devolver a posse", () => {
    const h = setup();
    const cause = new Error("leitura do gasto indisponível");
    const cancelError = new Error("timer não foi cancelado");
    vi.spyOn(h.store.repository, "cacheCostTotals").mockImplementationOnce(() => {
      throw cause;
    });
    h.cancelPulse.mockImplementationOnce(() => {
      throw cancelError;
    });

    expect(caughtLaunchError(h.start)).toBe(cause);
    expect(h.cancelPulse).toHaveBeenCalledTimes(1);
    expect(h.warn).toHaveBeenCalledTimes(1);
    expect(h.warn).toHaveBeenCalledWith(expect.stringContaining(cancelError.message));
    expect(h.lease()).toBeUndefined();
    expect(h.observer.locks.acquireRunLease(runId, holder, h.clock.now, RUN_LEASE_TTL)).toBe(3);
    const successor = h.lease();
    h.clock.now += pulseDelay;
    for (const fire of [...h.activePulses]) fire();
    expect(h.lease()).toEqual(successor);
    expect(h.activePulses.size).toBe(0);
    expect(h.runtime.spawn).not.toHaveBeenCalled();
  });

  it.each(["lança", "recusa"] as const)(
    "preserva a causa e registra a liberação não confirmada quando a escrita %s",
    (mode) => {
      const h = setup();
      const cause = new Error("leitura falhou");
      vi.spyOn(h.store.repository, "getRunSpend").mockImplementationOnce(() => {
        throw cause;
      });
      const release = vi
        .spyOn(h.store.locks, "releaseRunLeaseAtFence")
        .mockImplementationOnce(() => {
          if (mode === "lança") throw new Error("devolução indisponível");
          return false;
        });

      expect(caughtLaunchError(h.start)).toBe(cause);
      expect(release).toHaveBeenCalledWith(runId, holder, 2);
      expect(h.cancelPulse).toHaveBeenCalledBefore(release);
      expect(h.warn).toHaveBeenCalledTimes(1);
      expect(h.warn).toHaveBeenCalledWith(
        expect.stringContaining(mode === "lança" ? "devolução indisponível" : runId),
      );
      const retained = h.lease();
      expect(retained).toEqual({ holder, expires_at: startTime + RUN_LEASE_TTL });
      h.clock.now += pulseDelay;
      for (const fire of [...h.pulses]) fire();
      expect(h.lease()).toEqual(retained);
      expect(h.activePulses.size).toBe(0);
      expect(h.runtime.spawn).not.toHaveBeenCalled();
      h.clock.now += RUN_LEASE_TTL;
      expect(
        h.observer.locks.acquireRunLease(runId, h.observer.holder, h.clock.now, RUN_LEASE_TTL),
      ).toBe(3);
    },
  );

  it("mantém as recusas por ocupação e orçamento, a prévia e a retomada válida", async () => {
    const h = setup();
    const before = h.snapshot();
    const reader = vi.spyOn(h.store.repository, "getRunSpend");
    const occupied = h.observer.locks.acquireRunLease(
      runId,
      h.observer.holder,
      h.clock.now,
      RUN_LEASE_TTL,
    );
    if (occupied === null) throw new Error("o outro operador precisa da posse");
    const busy = h.start();
    expect("error" in busy && busy.error).toContain("another process");
    expect(reader).not.toHaveBeenCalled();
    expect(h.pulses).toHaveLength(0);
    expect(h.observer.locks.releaseRunLeaseAtFence(runId, h.observer.holder, occupied)).toBe(true);

    const spent = h.start(12);
    expect("error" in spent && spent.error).toContain("already spent 12 tokens");
    expect(h.lease()).toBeUndefined();
    expect(h.activePulses.size).toBe(0);
    expect(h.runtime.spawn).not.toHaveBeenCalled();
    const fenceBeforePreview = h.observer.locks.runFenceOf(runId);
    await expect(h.preview()).resolves.toMatchObject({ run_id: runId, leaves_to_spawn: 1 });
    expect(h.observer.locks.runFenceOf(runId)).toBe(fenceBeforePreview);
    expect(h.lease()).toBeUndefined();
    expect(h.runtime.spawn).not.toHaveBeenCalled();
    expect(h.snapshot()).toEqual(before);

    expect(h.start()).toEqual({ run_id: runId, status: "started" });
    await expect(h.service.status(runId, true)).resolves.toMatchObject({ status: "complete" });
    expect(h.runtime.spawn).toHaveBeenCalledTimes(1);
    expect(h.observer.repository.getRunSpend(runId)).toMatchObject({
      tokens_in: 7n,
      tokens_out: 8n,
    });
    expect(h.lease()).toBeUndefined();
    expect(h.activePulses.size).toBe(0);
    expect(h.warn).not.toHaveBeenCalled();
  });
});
