import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runWorkflowCommand } from "../src/commands/workflow.js";
import { openStateDatabase, WorkflowRepository } from "../src/state/index.js";
import { SqliteWorkflowCache } from "../src/workflow/sqlite-cache.js";
import { readTemplateStats } from "../src/workflow/template-stats.js";
import { workflowTemplatesHandler } from "../src/workflow/templates.js";

const MAXIMUM = Number.MAX_SAFE_INTEGER;
const DIMENSIONS = [
  "tokens_in",
  "tokens_out",
  "cache_read_tokens",
  "cache_write_tokens",
  "reasoning_tokens",
];
const INVALID = "SQLITE_WORKFLOW_COST_INVALID";
const UNSAFE = "SQLITE_INTEGER_UNSAFE";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "lohra-custos-1445-"));
  const databasePath = join(home, "state.db");
  cleanup.push(() => {
    rmSync(home, { recursive: true, force: true });
  });
  const connection = openStateDatabase(databasePath);
  cleanup.push(() => {
    connection.close();
  });
  const { database } = connection;
  const repository = new WorkflowRepository(database);
  const cache = new SqliteWorkflowCache(database, "principal", () => {
    throw new Error("uma leitura de custos não solicita posse");
  });
  function seedCost(id: string, ...values: (number | bigint | null)[]) {
    database
      .prepare(
        `INSERT INTO workflow_node_cost(run_id, content_hash, tokens_in, tokens_out,
        cache_read_tokens, cache_write_tokens, reasoning_tokens) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("principal", id, ...values);
  }

  function seedRun(
    id: string,
    spend: readonly [number | bigint, number | bigint] | null,
    {
      ref = "oficina",
      hash = "r1",
      status = "complete",
    }: {
      ref?: string;
      hash?: string | null;
      status?: string;
    } = {},
  ) {
    database
      .prepare(
        "INSERT INTO workflow_run_state(run_id,status,updated_at,template_ref,template_hash) VALUES (?,?,1000,?,?)",
      )
      .run(id, status, ref, hash);
    if (spend !== null) {
      database
        .prepare(
          "INSERT INTO workflow_run_spend(run_id,tokens_in,tokens_out,updated_at) VALUES (?,?,?,1000)",
        )
        .run(id, ...spend);
    }
  }

  const snapshot = () => ({
    runs: database.prepare("SELECT * FROM workflow_run_state ORDER BY run_id").all(),
    spend: database.prepare("SELECT * FROM workflow_run_spend ORDER BY run_id").all(),
    cells: database.prepare("SELECT * FROM workflow_node_cost ORDER BY run_id, content_hash").all(),
  });
  return { home, databasePath, database, repository, cache, seedCost, seedRun, snapshot };
}

describe("custos totais das etapas no cache SQLite", () => {
  it.each(DIMENSIONS)("recusa parcela negativa oculta em %s", (column) => {
    const h = fixture();
    h.seedCost("legítima", 50, 50, 50, 50, 50);
    h.seedCost("legada", 0, 0, 0, 0, 0);
    h.database
      .prepare(`UPDATE workflow_node_cost SET ${column} = -40 WHERE content_hash = 'legada'`)
      .run();
    const before = h.snapshot();

    expect.soft(() => h.cache.totalCost()).toThrow(expect.objectContaining({ code: INVALID }));
    expect.soft(() => h.cache.totalSplit()).toThrow(expect.objectContaining({ code: INVALID }));
    expect(h.snapshot()).toEqual(before);
  });

  it.each(DIMENSIONS)("recusa contador e subtotal fora da faixa em %s", (column) => {
    const h = fixture();
    h.seedCost("primeira", 0, 0, 0, 0, 0);
    h.seedCost("segunda", 0, 0, 0, 0, 0);
    const update = h.database.prepare(
      `UPDATE workflow_node_cost SET ${column} = ? WHERE content_hash = ?`,
    );
    update.run(BigInt(MAXIMUM) + 1n, "primeira");
    const individuallyUnsafe = h.snapshot();
    expect.soft(() => h.cache.totalSplit()).toThrow(expect.objectContaining({ code: UNSAFE }));
    expect(h.snapshot()).toEqual(individuallyUnsafe);

    update.run(MAXIMUM, "primeira");
    update.run(2, "segunda");
    const totalUnsafe = h.snapshot();
    expect.soft(() => h.cache.totalCost()).toThrow(expect.objectContaining({ code: UNSAFE }));
    expect.soft(() => h.cache.totalSplit()).toThrow(expect.objectContaining({ code: UNSAFE }));
    expect(h.snapshot()).toEqual(totalUnsafe);
  });

  it("recusa a soma de entrada e saída quando apenas a soma fica fora da faixa", () => {
    const h = fixture();
    h.seedCost("entrada", MAXIMUM, 0, null, null, null);
    h.seedCost("saída", 0, 2, null, null, null);
    expect.soft(() => h.cache.totalCost()).toThrow(expect.objectContaining({ code: UNSAFE }));
    expect(() => h.cache.totalSplit()).toThrow(expect.objectContaining({ code: UNSAFE }));
  });

  it("mantém ausência, zero, detalhes separados, limite exato e isolamento do fluxo", () => {
    const h = fixture();
    expect(h.cache.totalCost()).toEqual({ inputTokens: 0, outputTokens: 0 });
    h.seedCost("zero", 0, 0, null, null, null);
    expect(h.cache.totalSplit()).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    });
    h.seedCost("entrada", MAXIMUM - 2, 0, 5, null, 9);
    h.seedCost("saída", 0, 2, null, 7, 0);
    h.database
      .prepare(
        "INSERT INTO workflow_node_cost(run_id,content_hash,tokens_in) VALUES ('outro','legado',-40)",
      )
      .run();
    expect(h.cache.totalCost()).toEqual({ inputTokens: MAXIMUM - 2, outputTokens: 2 });
    expect(h.cache.totalSplit()).toEqual({
      inputTokens: MAXIMUM - 2,
      outputTokens: 2,
      cacheReadTokens: 5,
      cacheWriteTokens: 7,
      reasoningTokens: 9,
    });
  });
});

describe("custos por nome e revisão da biblioteca", () => {
  it.each([
    { spend: [50, -40], error: INVALID },
    { spend: [-40, 50], error: INVALID },
    { spend: [MAXIMUM + 1, 0], error: UNSAFE },
    { spend: [0, MAXIMUM + 1], error: UNSAFE },
    { spend: [MAXIMUM, 2], error: UNSAFE },
    { spend: [30, 0.25], error: UNSAFE },
  ] as const)("recusa execução com custo inválido $spend nos dois níveis", ({ spend, error }) => {
    const h = fixture();
    h.seedRun("legada", spend);
    const before = h.snapshot();
    expect
      .soft(() => h.repository.templateRunStats(10))
      .toThrow(expect.objectContaining({ code: error }));
    expect
      .soft(() => h.repository.templateRunStats(10, true))
      .toThrow(expect.objectContaining({ code: error }));
    expect(h.snapshot()).toEqual(before);
  });

  it("recusa subtotal inválido num grupo formado por execuções válidas", () => {
    const h = fixture();
    h.seedRun("primeira", [MAXIMUM, 0]);
    h.seedRun("segunda", [0, 2]);
    expect
      .soft(() => h.repository.templateRunStats(10))
      .toThrow(expect.objectContaining({ code: UNSAFE }));
    expect(() => h.repository.templateRunStats(10, true)).toThrow(
      expect.objectContaining({ code: UNSAFE }),
    );
  });

  it("recusa soma inválida entre grupos de estado ou revisão do mesmo modelo", () => {
    const h = fixture();
    h.seedRun("primeira", [MAXIMUM, 0], { hash: "r1" });
    h.seedRun("outra-revisão", [0, 2], { hash: "r2", status: "failed" });
    expect(h.repository.templateRunStats(10).map((group) => group.tokens)).toEqual([MAXIMUM, 2]);
    expect
      .soft(() => readTemplateStats(h.repository))
      .toThrow(expect.objectContaining({ code: UNSAFE }));
    h.database
      .prepare("UPDATE workflow_run_state SET status = 'complete' WHERE run_id = ?")
      .run("outra-revisão");
    expect(h.repository.templateRunStats(10, true).map((group) => group.tokens)).toEqual([
      MAXIMUM,
      2,
    ]);
    expect(() => readTemplateStats(h.repository)).toThrow(
      expect.objectContaining({ code: UNSAFE }),
    );
  });

  it("recusa soma inválida entre estados da revisão mesmo quando o limite a esconde no total por nome", () => {
    const h = fixture();
    h.seedRun("primeira", [MAXIMUM, 0], { hash: "r1" });
    h.seedRun("outra-revisão", [0, 0], { hash: "r2", status: "degraded" });
    h.seedRun("primeira-falha", [0, 2], { hash: "r1", status: "failed" });
    expect(h.repository.templateRunStats(2).map((group) => group.status)).toEqual([
      "complete",
      "degraded",
    ]);
    expect(h.repository.templateRunStats(2, true).map((group) => group.status)).toEqual([
      "complete",
      "failed",
    ]);
    expect(() => readTemplateStats(h.repository, 2)).toThrow(
      expect.objectContaining({ code: UNSAFE }),
    );
  });

  it("mantém média por versão e nome, ausência, zero, ordem e limites independentes", () => {
    const h = fixture();
    h.seedRun("medida", [50, 10]);
    h.seedRun("ausente", null, { hash: null });
    h.seedRun("zero", [0, 0], { hash: "r2" });
    h.seedRun("separado", [MAXIMUM, 0], { ref: "segundo" });
    h.seedRun("fora-do-limite", [50, -40], { ref: "terceiro" });
    const board = readTemplateStats(h.repository, 2);

    expect([...board.byRef.keys()]).toEqual(["oficina", "segundo"]);
    expect(board.byRef.get("oficina")).toMatchObject({ avg_tokens: 20, runs: 3 });
    expect(board.byRef.get("segundo")?.avg_tokens).toBe(MAXIMUM);
    expect(board.revisions.get("oficina")).toMatchObject([
      { template_hash: null, stats: { avg_tokens: 0, runs: 1 } },
      { template_hash: "r1", stats: { avg_tokens: 60, runs: 1 } },
    ]);
    expect(board.truncated).toBe(true);
  });

  it("arredonda a média válida sem perder precisão perto do limite", () => {
    const h = fixture();
    h.seedRun("medida", [MAXIMUM - 3, 0]);
    h.seedRun("ausente", null);
    h.seedRun("zero", [0, 0]);
    const board = readTemplateStats(h.repository);
    expect(board.byRef.get("oficina")?.avg_tokens).toBe(3_002_399_751_580_329);
    expect(board.revisions.get("oficina")?.[0]?.stats.avg_tokens).toBe(3_002_399_751_580_329);
  });

  it("operador e agente recebem o aviso e preservam os modelos sem publicar custo falso", async () => {
    const h = fixture();
    mkdirSync(join(h.home, "workflows"));
    for (const name of ["oficina", "segundo"]) {
      writeFileSync(
        join(h.home, "workflows", name + ".json"),
        JSON.stringify({
          meta: { name },
          nodes: [{ id: "folha", type: "agent", prompt: "Produza um resumo local" }],
        }),
      );
    }
    h.seedRun("corrompida", [50, -40]);
    h.seedRun("válida", [40, 0], { ref: "segundo" });
    const before = h.snapshot();
    let stdout = "";
    let stderr = "";
    const exit = await runWorkflowCommand({
      action: "templates",
      databasePath: h.databasePath,
      home: h.home,
      args: { json: true },
      stdout: (value) => {
        stdout += value;
      },
      stderr: (value) => {
        stderr += value;
      },
    });
    const list = workflowTemplatesHandler(h.home, () => readTemplateStats(h.repository));
    const agent = await list({});
    const named = await list({ name: "oficina" });
    expect(exit).toBe(0);
    expect.soft(stderr).toContain("template stats unavailable");
    for (const output of [stdout, agent]) {
      const parsed = JSON.parse(output) as { stats_error?: string };
      expect.soft(parsed.stats_error).toContain("tokens_out");
      expect.soft(parsed).toMatchObject({
        templates: [{ ref: "oficina" }, { ref: "segundo" }],
      });
      expect.soft(output).not.toContain("avg_tokens");
    }
    const parsed = JSON.parse(named) as { stats_error?: string };
    expect.soft(parsed.stats_error).toContain("tokens_out");
    expect.soft(parsed).toMatchObject({ ref: "oficina" });
    expect.soft(named).not.toContain("avg_tokens");
    expect(h.snapshot()).toEqual(before);
  });
});
