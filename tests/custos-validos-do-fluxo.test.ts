import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LockRepository,
  openStateDatabase,
  WorkflowRepository,
  type StateWarning,
} from "../src/state/index.js";
import type { CacheCostInput, Ownership } from "../src/state/workflow-repository.js";
import { previewResume } from "../src/workflow/cache-preview.js";
import type { ChildRuntime } from "../src/workflow/runtime.js";
import { WorkflowService } from "../src/workflow/service.js";

const RUN = "custos";
const NOW = 1_000;
const BASE_COST = { tokensIn: 11, tokensOut: 12, cacheRead: 3, cacheWrite: 4, reasoning: 5 };
const ZERO_COST = { tokensIn: 0, tokensOut: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
const SPEC = {
  meta: { name: "custos" },
  nodes: [{ id: "proximo", type: "agent", prompt: "Produza um resultado local" }],
};
const DIMENSIONS = [
  ["tokensIn", "tokens_in"],
  ["tokensOut", "tokens_out"],
  ["cacheRead", "cache_read_tokens"],
  ["cacheWrite", "cache_write_tokens"],
  ["reasoning", "reasoning_tokens"],
] as const;
const WRITES = ["custo", "célula", "fluxo"] as const;
type Write = (typeof WRITES)[number];

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
});

function harness() {
  const homeRoot = mkdtempSync(join(tmpdir(), "lohra-custos-1439-"));
  const connection = openStateDatabase(join(homeRoot, "state.db"));
  cleanup.push(() => {
    connection.close();
    rmSync(homeRoot, { recursive: true, force: true });
  });
  const database = connection.database;
  const warning = vi.fn<(event: StateWarning) => void>();
  const repository = new WorkflowRepository(database, warning);
  const locks = new LockRepository(database);
  const holder = "operador";
  const fence = locks.acquireRunLease(RUN, holder, NOW, 900);
  if (fence === null) throw new Error("esperada posse válida");
  const owner = { holder, fence, now: NOW };

  function write(kind: Write, hash: string, cost: CacheCostInput, ownership: Ownership = owner) {
    const { tokensIn, tokensOut, cacheRead, cacheWrite, reasoning } = cost;
    switch (kind) {
      case "custo":
        return repository.putCacheCost(
          RUN,
          hash,
          tokensIn,
          tokensOut,
          cacheRead,
          cacheWrite,
          reasoning,
          ownership,
        );
      case "célula":
        return repository.putCacheCellWithCost(
          RUN,
          hash,
          "etapa",
          JSON.stringify(cost),
          "complete",
          ownership,
          cost,
          "v1",
        );
      case "fluxo":
        return repository.putRunSpend(
          RUN,
          null,
          tokensIn,
          tokensOut,
          cacheRead,
          cacheWrite,
          reasoning,
          ownership,
        );
    }
  }

  function seedCost(hash: string, ...cost: readonly (number | bigint | string | null)[]) {
    database
      .prepare(
        `INSERT INTO workflow_node_cost
          (run_id, content_hash, tokens_in, tokens_out, cache_read_tokens,
           cache_write_tokens, reasoning_tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(RUN, hash, ...cost);
  }

  function seedSpend(...cost: readonly (number | bigint | string | null)[]) {
    database
      .prepare(
        `INSERT INTO workflow_run_spend
          (run_id, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens,
           reasoning_tokens, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(RUN, ...cost, NOW);
  }

  function costsSnapshot() {
    return {
      cells: database.prepare("SELECT * FROM workflow_node_cache ORDER BY content_hash").all(),
      costs: database.prepare("SELECT * FROM workflow_node_cost ORDER BY content_hash").all(),
      spend: database.prepare("SELECT * FROM workflow_run_spend").all(),
    };
  }

  function paused(budget: number) {
    expect(
      repository.putRunState(RUN, {
        name: "custos",
        owner: holder,
        status: "paused",
        pauseReason: "token_budget_exhausted",
        pausePayloadJson: null,
        specJson: JSON.stringify(SPEC),
        argsJson: "{}",
        tokenBudget: budget,
        tainted: false,
        progressJson: null,
        auditSegmentId: null,
        updatedAt: NOW,
        ...owner,
      }),
    ).toBe(true);
    expect(locks.releaseRunLeaseAtFence(RUN, holder, owner.fence)).toBe(true);
  }

  const spawn = vi.fn(() => "folha-local");
  const installLeafSandbox = vi.fn(() => ({ dispose: () => undefined }));
  const runtime: ChildRuntime = {
    spawn,
    collect: () => ({
      status: "complete",
      output: { local: true },
      usage: {
        inputTokens: 3,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      },
    }),
    cancel: () => undefined,
    steer: () => undefined,
    installLeafSandbox,
  };

  return {
    database,
    locks,
    repository,
    owner,
    warning,
    write,
    seedCost,
    seedSpend,
    costsSnapshot,
    paused,
    spawn,
    installLeafSandbox,
    preview: () => previewResume({ database, repository, locks, runId: RUN, now: NOW, tiers: {} }),
    service: () =>
      new WorkflowService({
        runtime,
        homeRoot,
        environment: {},
        timerFactory: () => ({ cancel: () => undefined }),
        store: { database, repository, locks, holder, ttl: 900, ownershipOf: () => owner },
      }),
  };
}

describe.each(WRITES)("escrita de %s em SQLite com posse válida", (kind) => {
  it.each(DIMENSIONS)("recusa %s fora da faixa antes de truncar e mantém dados", (dimension) => {
    const h = harness();
    const invalid = [-40, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1];
    const empty = h.costsSnapshot();
    for (const value of invalid) {
      expect
        .soft(() => h.write(kind, "novo", { ...BASE_COST, [dimension]: value }))
        .toThrow(RangeError);
    }
    expect.soft(h.costsSnapshot()).toEqual(empty);

    expect(h.write(kind, "existente", BASE_COST)).toBe(true);
    const before = h.costsSnapshot();
    for (const value of invalid) {
      expect
        .soft(() => h.write(kind, "existente", { ...ZERO_COST, [dimension]: value }))
        .toThrow(RangeError);
    }
    expect(h.costsSnapshot()).toEqual(before);
  });

  it("preserva representações positivas válidas e recusa substituição sem posse", () => {
    const h = harness();
    const fractional = {
      tokensIn: 11.9,
      tokensOut: 12.1,
      cacheRead: 3.99,
      cacheWrite: 4.25,
      reasoning: Number.MAX_SAFE_INTEGER,
    };
    expect(h.write(kind, "existente", fractional)).toBe(true);
    if (kind === "fluxo") {
      expect(h.repository.getRunSpend(RUN)).toMatchObject({
        token_budget: null,
        tokens_in: 11n,
        tokens_out: 12n,
        cache_read_tokens: 3n,
        cache_write_tokens: 4n,
        reasoning_tokens: BigInt(Number.MAX_SAFE_INTEGER),
      });
    } else {
      expect(h.repository.getCacheCost(RUN, "existente")).toEqual({
        ...BASE_COST,
        reasoning: Number.MAX_SAFE_INTEGER,
      });
    }
    const before = h.costsSnapshot();
    const stranger = { ...h.owner, holder: "sem-posse" };
    expect(h.write(kind, "novo", ZERO_COST, stranger)).toBe(false);
    expect(h.write(kind, "existente", ZERO_COST, stranger)).toBe(false);
    expect(h.warning.mock.calls.map(([event]) => event)).toEqual([
      { cause: "STALE_FENCE_WRITE", runId: RUN, fence: h.owner.fence },
      { cause: "STALE_FENCE_WRITE", runId: RUN, fence: h.owner.fence },
    ]);
    expect(h.costsSnapshot()).toEqual(before);
  });
});

it("reverte a célula e o carimbo caso o SQLite recuse a outra metade da transação", () => {
  const h = harness();
  expect(h.write("célula", "existente", BASE_COST)).toBe(true);
  const before = h.costsSnapshot();
  h.database.exec(`
    CREATE TRIGGER recusa_custo BEFORE INSERT ON workflow_node_cost
    BEGIN SELECT RAISE(ABORT, 'custo recusado no SQLite'); END;
  `);
  expect(() => h.write("célula", "existente", ZERO_COST)).toThrow("custo recusado no SQLite");
  expect(() => h.write("célula", "novo", ZERO_COST)).toThrow("custo recusado no SQLite");
  expect(h.costsSnapshot()).toEqual(before);
});

describe("custos históricos", () => {
  it.each(DIMENSIONS)("recusa a parcela %s mesmo quando 50 e -40 somam 10", (_, column) => {
    const h = harness();
    h.seedCost("primeira", 50, 50, 50, 50, 50);
    h.seedCost("segunda", 0, 0, 0, 0, 0);
    h.seedSpend(50, 50, 50, 50, 50);
    h.database
      .prepare(`UPDATE workflow_node_cost SET ${column} = -40 WHERE content_hash = 'segunda'`)
      .run();
    h.database.prepare(`UPDATE workflow_run_spend SET ${column} = -40`).run();
    const before = h.costsSnapshot();

    expect.soft(() => h.repository.getCacheCost(RUN, "segunda")).toThrow(column);
    expect.soft(() => h.repository.cacheCostTotals(RUN)).toThrow(column);
    expect.soft(() => h.repository.cacheCostSplit(RUN)).toThrow(column);
    expect.soft(() => h.repository.getRunSpend(RUN)).toThrow(column);
    expect(h.repository.getCacheCost(RUN, "primeira")).toEqual({
      tokensIn: 50,
      tokensOut: 50,
      cacheRead: 50,
      cacheWrite: 50,
      reasoning: 50,
    });
    expect(h.costsSnapshot()).toEqual(before);
  });

  it.each([0.5, Number.POSITIVE_INFINITY, 9_007_199_254_740_992n, "inválido"])(
    "recusa a representação armazenada %s",
    (value) => {
      const h = harness();
      h.seedCost("legado", 5, value, null, null, null);
      h.seedSpend(5, value, null, null, null);
      const before = h.costsSnapshot();
      expect.soft(() => h.repository.getCacheCost(RUN, "legado")).toThrow("tokens_out");
      expect.soft(() => h.repository.cacheCostTotals(RUN)).toThrow("tokens_out");
      expect.soft(() => h.repository.getRunSpend(RUN)).toThrow("tokens_out");
      expect(h.costsSnapshot()).toEqual(before);
    },
  );

  it("recusa um total fora da faixa segura mesmo com parcelas válidas", () => {
    const h = harness();
    h.seedCost("primeira", Number.MAX_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER, 0, 0);
    h.seedCost("segunda", 1, 0, 1, 0, 0);
    expect(h.repository.getCacheCost(RUN, "segunda")?.tokensIn).toBe(1);
    expect(() => h.repository.cacheCostTotals(RUN)).toThrow("tokens_in");
    expect(() => h.repository.cacheCostSplit(RUN)).toThrow("cache_read");
  });

  it("preserva o maior total seguro de entrada e saída com detalhamento separado", () => {
    const h = harness();
    const tokensIn = Number.MAX_SAFE_INTEGER - 2;
    h.seedCost("entrada", tokensIn, 0, 5, 7, 0);
    h.seedCost("saída", 0, 2, 3, 0, 1);
    h.seedSpend(tokensIn, 2, 8, 7, 1);
    const before = h.costsSnapshot();

    expect(h.repository.cacheCostTotals(RUN)).toEqual({ tokensIn, tokensOut: 2 });
    expect(h.repository.cacheCostSplit(RUN)).toEqual({ cacheRead: 8, cacheWrite: 7, reasoning: 1 });
    expect(h.repository.getRunSpend(RUN)).toMatchObject({
      tokens_in: BigInt(tokensIn),
      tokens_out: 2n,
      cache_read_tokens: 8n,
      cache_write_tokens: 7n,
      reasoning_tokens: 1n,
    });
    expect(h.costsSnapshot()).toEqual(before);
  });

  it("preserva ausência, zero medido e campos opcionais de linhas antigas", () => {
    const h = harness();
    expect(h.repository.getCacheCost(RUN, "inexistente")).toBeNull();
    expect(h.repository.getRunSpend(RUN)).toBeNull();
    expect(h.repository.cacheCostTotals(RUN)).toEqual({ tokensIn: 0, tokensOut: 0 });
    expect(h.repository.cacheCostSplit(RUN)).toEqual({ cacheRead: 0, cacheWrite: 0, reasoning: 0 });

    expect(h.write("célula", "zero", ZERO_COST)).toBe(true);
    expect(h.repository.getCacheCost(RUN, "zero")).toEqual(ZERO_COST);
    h.seedCost("legado", 15, 7, null, null, null);
    h.seedSpend(15, 7, null, null, null);
    expect(h.repository.getCacheCost(RUN, "legado")).toEqual({
      ...ZERO_COST,
      tokensIn: 15,
      tokensOut: 7,
    });
    expect(h.repository.getRunSpend(RUN)).toMatchObject({
      token_budget: null,
      tokens_in: 15n,
      tokens_out: 7n,
      cache_read_tokens: null,
      cache_write_tokens: null,
      reasoning_tokens: null,
    });
    expect(h.repository.cacheCostTotals(RUN)).toEqual({ tokensIn: 15, tokensOut: 7 });
    expect(h.repository.cacheCostSplit(RUN)).toEqual({ cacheRead: 0, cacheWrite: 0, reasoning: 0 });

    expect(
      h.repository.putCacheCellWithCost(RUN, "zero", "etapa", "{}", "complete", h.owner, null),
    ).toBe(true);
    expect(h.repository.getCacheCost(RUN, "zero")).toBeNull();
    expect(h.repository.getCacheCell(RUN, "zero")).toMatchObject({ status: "complete" });
  });
});

describe("prévia e retomada do fluxo", () => {
  it.each(["etapas", "fluxo"] as const)(
    "recusa custo legado inválido em %s antes da execução de uma folha",
    async (source) => {
      const h = harness();
      h.paused(30);
      h.seedCost("consumo-anterior", source === "etapas" ? 50 : 10, 0, 0, 0, 0);
      if (source === "etapas") h.seedCost("outra-etapa", -40, 0, 0, 0, 0);
      h.seedSpend(source === "etapas" ? 10 : 50, source === "etapas" ? 0 : -40, 0, 0, 0);
      const before = h.costsSnapshot();
      const runBefore = h.repository.getRunState(RUN);

      await expect
        .soft(h.preview())
        .rejects.toThrow(source === "etapas" ? "tokens_in" : "tokens_out");
      expect.soft(h.costsSnapshot()).toEqual(before);
      const service = h.service();
      await expect
        .soft(async () => {
          const result = service.start(null, {}, { resumeRunId: RUN });
          if ("run_id" in result) await service.status(result.run_id, true);
        })
        .rejects.toThrow(source === "etapas" ? "tokens_in" : "tokens_out");

      expect.soft(h.spawn).not.toHaveBeenCalled();
      expect.soft(h.installLeafSandbox).not.toHaveBeenCalled();
      expect.soft(h.repository.getRunState(RUN)).toEqual(runBefore);
      expect(h.costsSnapshot()).toEqual(before);
    },
  );

  it.each(["etapas", "fluxo"] as const)(
    "recusa soma de entrada e saída acima da faixa segura em %s",
    async (source) => {
      const h = harness();
      h.paused(30);
      if (source === "etapas") {
        h.seedCost("entrada", Number.MAX_SAFE_INTEGER, 0, 8, 0, 0);
        h.seedCost("saída", 0, 2, 0, 0, 1);
        h.seedSpend(10, 0, 0, 0, 0);
      } else {
        h.seedCost("anterior", 10, 0, 0, 0, 0);
        h.seedSpend(Number.MAX_SAFE_INTEGER, 2, 8, 0, 1);
      }
      const before = h.costsSnapshot();
      const runBefore = h.repository.getRunState(RUN);
      const read = () =>
        source === "etapas" ? h.repository.cacheCostTotals(RUN) : h.repository.getRunSpend(RUN);
      const unsafeTotal = { code: "SQLITE_INTEGER_UNSAFE" };

      expect.soft(read).toThrow(expect.objectContaining(unsafeTotal));
      await expect.soft(h.preview()).rejects.toMatchObject(unsafeTotal);
      const service = h.service();
      expect
        .soft(() => service.start(null, {}, { resumeRunId: RUN }))
        .toThrow(expect.objectContaining(unsafeTotal));
      expect.soft(h.spawn).not.toHaveBeenCalled();
      expect.soft(h.installLeafSandbox).not.toHaveBeenCalled();
      expect.soft(h.repository.getRunState(RUN)).toEqual(runBefore);
      expect(h.costsSnapshot()).toEqual(before);
    },
  );

  it.each([
    { row: [39, 11], cells: [34, 6], expected: [42n, 16n] },
    { row: [34, 6], cells: [39, 11], expected: [42n, 16n] },
    { row: [39, 11], cells: [35, 15], expected: [42n, 16n] },
  ])(
    "mantém limiar e fonte de custo com fontes sobrepostas ($row / $cells)",
    async ({ row, cells, expected }) => {
      for (const budget of [50, 51]) {
        const h = harness();
        h.paused(budget);
        h.seedCost("anterior", ...cells, 0, 0, 0);
        h.seedSpend(...row, 0, 0, 0);
        const before = h.costsSnapshot();

        const preview = await h.preview();
        expect(preview).toMatchObject({
          leaves_to_spawn: budget === 50 ? 0 : 1,
          nodes: [
            { node_id: "proximo", outcome: budget === 50 ? "token_budget_exhausted" : "recompute" },
          ],
        });
        expect(h.costsSnapshot()).toEqual(before);
        expect(h.spawn).not.toHaveBeenCalled();

        const service = h.service();
        const actual = service.start(null, {}, { resumeRunId: RUN });
        if (budget === 50) {
          expect(actual).toHaveProperty("error");
          expect(h.spawn).not.toHaveBeenCalled();
          expect(h.costsSnapshot()).toEqual(before);
        } else {
          if ("error" in actual) throw new Error(actual.error);
          expect(await service.status(actual.run_id, true)).toMatchObject({ status: "complete" });
          expect(h.spawn).toHaveBeenCalledTimes(1);
          expect(h.repository.getRunSpend(RUN)).toMatchObject({
            tokens_in: expected[0],
            tokens_out: expected[1],
          });
        }
      }
    },
  );
});
