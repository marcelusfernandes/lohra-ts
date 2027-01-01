import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { usage } from "../src/pricing/usage.js";
import { openStateDatabase, type RunStateFields } from "../src/state/index.js";
import { sealReceipt } from "../src/workflow/delivery-receipts.js";
import { productionOwnershipStore } from "../src/workflow/ownership-store.js";
import { buildResumeIdentity } from "../src/workflow/resume-identity.js";
import { digest } from "../src/workflow/resume-identity-json.js";
import { readResumeRecord, type ResumeEntry } from "../src/workflow/resume-record.js";
import { WorkflowService, type OwnershipStore } from "../src/workflow/service.js";

const run = "relatorio";
const now = 1_000;
const initial = {
  name: "relatorio",
  owner: "operador",
  status: "paused",
  pauseReason: "checkpoint",
  pausePayloadJson: '{"checkpoint":{"semana":1},"resume_at":1500,"attempts":1}',
  specJson: '{"meta":{"name":"relatorio"},"nodes":[]}',
  argsJson: '{"semana":1}',
  tokenBudget: 100,
  tainted: true,
  progressJson: '{"total":2,"done":1}',
  auditSegmentId: "etapa-1",
  templateRef: "relatorios/semana",
  templateHash: "versao-1",
  updatedAt: now,
} satisfies Partial<RunStateFields>;

const contracts = {
  children: [{ node: "resumo", path: "resumo.txt", required: true, verify: "text" }],
};
const childSpec = JSON.stringify({
  meta: { name: "relatorio", contracts },
  nodes: [{ id: "resumo", type: "agent" }],
});
const hash = "a".repeat(64);

function childEvidence(week: number, segment: string, attempt: number) {
  const receipt = sealReceipt({
    version: 1,
    node: "resumo",
    required: true,
    verify: "text",
    status: "validated",
    cost: "measured",
    run: digest("runId", run),
    session: hash,
    profile: hash,
    objective: hash,
    material: digest("material", { semana: week }),
    criterion: digest("criterion", contracts),
    destination: hash,
    segment: digest("segmentId", segment),
    source_segment: digest("segmentId", segment),
    sub_id: "filho",
    attempt,
    turn: 1,
    cell: hash,
    response: hash,
    physical: hash,
    sha256: hash,
  });
  const spent = usage({ inputTokens: attempt });
  const entries = [{ node: receipt.node, phase: "confirmed", cost: "measured", usage: spent }];
  return {
    child_receipts: [receipt],
    child_recovery: {
      entries,
      spent,
      checksum: digest("childRecovery", [[receipt], entries, spent]),
    },
  };
}

function decision(attempt: number): ResumeEntry {
  const result = buildResumeIdentity(
    JSON.stringify({
      version: 1,
      runId: run,
      steps: [
        {
          stepId: "resumo",
          childId: "filho",
          attempt,
          obligation: "entregar resumo",
          operation: "call",
          tool: "write_file",
          parameters: { semana: attempt },
          destination: "resumo.txt",
          permissions: ["escrita"],
          dependsOn: [],
          route: { provider: "local" },
        },
      ],
      completions: [],
    }),
  );
  if (!result.ok) throw new Error(result.reason);
  return { identity: result.identity, attempt, reason: attempt === 1 ? null : "operator" };
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function acquire(store: OwnershipStore) {
  const time = store.ownershipOf().now;
  const fence = store.locks.acquireRunLease(run, store.holder, time, store.ttl);
  if (fence === null) throw new Error("a aquisição da posse falhou");
  return { fence, holder: store.holder, now: time };
}

function release(store: OwnershipStore) {
  expect(store.locks.releaseRunLease(run, store.holder)).toBe(true);
}

function harness() {
  const root = mkdtempSync(join(tmpdir(), "lohra-cancelar-sem-regredir-"));
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true });
  });
  let clock = now;
  const warnings = vi.fn();
  function connect(holder: string) {
    const connection = openStateDatabase(join(root, "state.db"));
    cleanups.push(() => {
      connection.close();
    });
    return productionOwnershipStore(connection.database, {
      holder,
      now: () => clock,
      warning: warnings,
    });
  }
  const operator = connect("operador");
  const writer = connect("escritor");
  const forbidden = vi.fn(() => {
    throw new Error("o cancelamento persistido não pode executar um agente filho");
  });
  const service = new WorkflowService({
    store: operator,
    runtime: { spawn: forbidden, collect: forbidden, steer: forbidden, cancel: forbidden },
  });

  function seed(overrides: Partial<RunStateFields> = {}) {
    const ownership = acquire(writer);
    expect(writer.repository.putRunState(run, { ...initial, ...overrides, ...ownership })).toBe(
      true,
    );
    return ownership;
  }

  function row() {
    return writer.repository.getRunState(run);
  }

  function interleave(concurrentWrite: () => void) {
    const put = operator.repository.putRunState.bind(operator.repository);
    return vi.spyOn(operator.repository, "putRunState").mockImplementationOnce((id, fields) => {
      expect(id).toBe(run);
      expect(fields).toMatchObject({ status: "cancelled", requireUnleased: true, now });
      concurrentWrite();
      return put(id, fields);
    });
  }

  return {
    service,
    operator,
    writer,
    forbidden,
    warnings,
    seed,
    row,
    interleave,
    expire: () => {
      clock += writer.ttl;
      return clock;
    },
  };
}

function cancelled(row: Record<string, unknown> | null, updatedAt = now) {
  return {
    ...row,
    status: "cancelled",
    pause_reason: null,
    pause_payload_json: null,
    updated_at: updatedAt,
  };
}

describe("#1402, cancelamento durável com duas conexões SQLite", () => {
  it("cancela a versão que confirmou uma nova semana, segmento, decisão, pivô e entrega", async () => {
    const { service, operator, writer, seed, row, interleave, forbidden } = harness();
    const oldPivot = { provider: "local", model: "primeiro" };
    const newPivot = { provider: "local", model: "segundo" };
    const first = seed({
      specJson: childSpec,
      pausePayloadJson: JSON.stringify({ ...childEvidence(1, "etapa-1", 1), pivots: [oldPivot] }),
    });
    const prior = decision(1);
    writer.repository.changeResumeRecord(run, "prepare", prior, () => first);
    writer.repository.changeResumeRecord(run, "confirm", prior, () => first);
    release(writer);
    const before = row();
    const evidence = childEvidence(2, "etapa-2", 2);
    const pivots = [oldPivot, newPivot];
    const currentDecision = decision(2);
    let latest: Record<string, unknown> | null = null;

    const write = interleave(() => {
      expect(row()).toEqual(before);
      expect(before).toMatchObject({
        args_json: initial.argsJson,
        audit_segment_id: "etapa-1",
        updated_at: now,
      });
      const current = seed({
        specJson: childSpec,
        argsJson: '{ "semana": 2 }',
        auditSegmentId: "etapa-2",
        tokenBudget: 200,
        pausePayloadJson: JSON.stringify({
          ...evidence,
          pivots,
          checkpoint: { semana: 2 },
          resume_at: 1999,
          attempts: 2,
        }),
        progressJson: '{ "total": 2, "done": 2 }',
      });
      writer.repository.changeResumeRecord(run, "prepare", currentDecision, () => current);
      writer.repository.changeResumeRecord(run, "confirm", currentDecision, () => current);
      release(writer);
      latest = row();
      expect(latest).toMatchObject({
        args_json: '{ "semana": 2 }',
        audit_segment_id: "etapa-2",
        token_budget: 200n,
        updated_at: now,
        status: "paused",
      });
    });

    expect(await service.cancel(run)).toEqual({ run_id: run, status: "cancelled" });
    expect(write).toHaveBeenCalledOnce();
    const after = row();
    expect(after).toEqual({
      ...cancelled(latest),
      pause_payload_json: expect.any(String) as unknown,
    });
    const pause = JSON.parse(String(after?.pause_payload_json)) as Record<string, unknown>;
    expect(pause).toEqual({ ...evidence, pivots, resume_record: expect.any(Object) as unknown });
    expect(readResumeRecord(operator, run)).toEqual({
      status: "ok",
      confirmed: currentDecision,
      pending: null,
    });
    expect(forbidden).not.toHaveBeenCalled();
  });

  it.each([
    [
      "progresso",
      { progressJson: '{"total":2,"done":2}' },
      "progress_json",
      '{"total":2,"done":2}',
    ],
    ["segmento", { auditSegmentId: "etapa-2" }, "audit_segment_id", "etapa-2"],
    ["argumentos", { argsJson: '{"semana":2}' }, "args_json", '{"semana":2}'],
    ["orçamento", { tokenBudget: 200 }, "token_budget", 200n],
  ] as const)(
    "conserva a alteração isolada de %s no mesmo instante",
    async (_label, update, field, value) => {
      const { service, writer, seed, row, interleave, forbidden } = harness();
      seed();
      release(writer);
      const before = row();
      const changed = { ...before, [field]: value };
      expect(before?.[field]).not.toBe(value);
      interleave(() => {
        seed(update);
        release(writer);
        expect(row()).toEqual(changed);
      });

      expect(await service.cancel(run)).toEqual({ run_id: run, status: "cancelled" });
      expect(row()).toEqual(cancelled(changed));
      expect(forbidden).not.toHaveBeenCalled();
    },
  );

  it("conserva uma entrega isolada, inclusive quando os argumentos e o segmento não mudam", async () => {
    const { service, writer, seed, row, interleave } = harness();
    const old = childEvidence(1, "etapa-1", 1);
    const newer = childEvidence(1, "etapa-1", 2);
    seed({ specJson: childSpec, pausePayloadJson: JSON.stringify(old) });
    release(writer);
    const before = row();
    interleave(() => {
      seed({ specJson: childSpec, pausePayloadJson: JSON.stringify(newer) });
      release(writer);
      expect(row()).toEqual({ ...before, pause_payload_json: JSON.stringify(newer) });
    });

    expect(await service.cancel(run)).toEqual({ run_id: run, status: "cancelled" });
    expect(row()).toEqual({
      ...cancelled(before),
      pause_payload_json: JSON.stringify({ ...newer, pivots: [] }),
    });
  });

  it("conserva a mudança isolada de decisão e seu pivô em uma execução sem filhos", async () => {
    const { service, operator, writer, seed, row, interleave } = harness();
    const pivots = [{ provider: "local", model: "primeiro" }];
    seed({ pausePayloadJson: JSON.stringify({ pivots, attempts: 2 }) });
    release(writer);
    const before = row();
    const next = decision(1);
    interleave(() => {
      const ownership = acquire(writer);
      writer.repository.changeResumeRecord(run, "prepare", next, () => ownership);
      writer.repository.changeResumeRecord(run, "confirm", next, () => ownership);
      release(writer);
      const current = row();
      expect(current).toEqual({ ...before, pause_payload_json: current?.pause_payload_json });
      expect(current?.pause_payload_json).not.toBe(before?.pause_payload_json);
    });

    expect(await service.cancel(run)).toEqual({ run_id: run, status: "cancelled" });
    expect(readResumeRecord(operator, run)).toEqual({
      status: "ok",
      confirmed: next,
      pending: null,
    });
    expect(JSON.parse(String(row()?.pause_payload_json))).toEqual({
      pivots,
      resume_record: expect.any(Object) as unknown,
    });
  });

  it("recusa a linha removida antes da gravação sem recriar a execução", async () => {
    const { service, writer, seed, row, interleave, forbidden } = harness();
    seed();
    release(writer);
    interleave(() => {
      const result = writer.database
        .prepare("DELETE FROM workflow_run_state WHERE run_id = ?")
        .run(run);
      expect(result.changes).toBe(1);
      expect(row()).toBeNull();
    });

    expect(await service.cancel(run)).toEqual({ error: "busy", run_id: run });
    expect(row()).toBeNull();
    expect(forbidden).not.toHaveBeenCalled();
  });

  it("recusa enquanto a segunda conexão ainda tem a posse e cancela após a liberação", async () => {
    const { service, writer, seed, row, interleave, warnings } = harness();
    seed();
    release(writer);
    let latest: Record<string, unknown> | null = null;
    interleave(() => {
      seed({ auditSegmentId: "etapa-2" });
      latest = row();
    });

    expect(await service.cancel(run)).toEqual({ error: "busy", run_id: run });
    expect(warnings).toHaveBeenCalledWith({ cause: "STALE_FENCE_WRITE", runId: run, fence: -1 });
    expect(row()).toEqual(latest);
    release(writer);
    expect(await service.cancel(run)).toEqual({ run_id: run, status: "cancelled" });
    expect(row()).toEqual(cancelled(latest));
  });

  it("cancela após a expiração sem alterar os demais dados gravados sob posse", async () => {
    const { service, seed, expire, row } = harness();
    seed();
    const before = row();
    const time = expire();
    expect(await service.cancel(run)).toEqual({ run_id: run, status: "cancelled" });
    expect(row()).toEqual(cancelled(before, time));
  });

  it("preserva o horário já gravado quando o relógio do cancelamento está atrás", async () => {
    const { service, writer, seed, row, interleave } = harness();
    seed();
    release(writer);
    const later = now + 10;
    let latest: Record<string, unknown> | null = null;
    interleave(() => {
      seed({ updatedAt: later, progressJson: '{"total":2,"done":2}' });
      release(writer);
      latest = row();
      expect(latest?.updated_at).toBe(later);
    });

    expect(await service.cancel(run)).toEqual({ run_id: run, status: "cancelled" });
    expect(row()).toEqual(cancelled(latest, later));
  });

  it("desfaz a gravação se um gatilho alterar os dados ao persistir o cancelamento", async () => {
    const { service, writer, seed, row } = harness();
    seed();
    release(writer);
    const before = row();
    writer.database.exec(`
      CREATE TRIGGER disturb_cancel AFTER INSERT ON workflow_run_state WHEN NEW.status = 'cancelled'
      BEGIN
        UPDATE workflow_run_state SET progress_json = NULL WHERE run_id = NEW.run_id;
      END
    `);

    expect(await service.cancel(run)).toEqual({ error: "busy", run_id: run });
    expect(row()).toEqual(before);
  });

  it.each([null, "resumo legado opaco", initial.pausePayloadJson])(
    "mantém o formato de cancelamento legado e os bytes dos campos de retomada com payload %s",
    async (pausePayloadJson) => {
      const { service, operator, writer, row } = harness();
      const args = '{ "item": 9007199254740993, "ratio": 1.0 }';
      const progress = '{ "total":2, "done":1 }';
      expect(
        writer.repository.putRunState(run, {
          ...initial,
          pausePayloadJson,
          argsJson: args,
          progressJson: progress,
          fence: null,
          holder: null,
          now,
          requireUnleased: true,
        }),
      ).toBe(true);
      const before = row();
      expect(before).toMatchObject({
        args_json: args,
        progress_json: progress,
        pause_payload_json: pausePayloadJson,
      });
      expect(await service.cancel(run)).toEqual({ run_id: run, status: "cancelled" });
      expect(row()).toEqual(cancelled(before));
      expect(readResumeRecord(operator, run)).toEqual({ status: "absent" });
    },
  );

  it("preserva a criação e as gravações subsequentes autorizadas por posse", () => {
    const { writer, seed, row } = harness();
    const ownership = seed({ status: "running" });
    expect(
      writer.repository.putRunState(run, {
        ...initial,
        ...ownership,
        status: "cancelled",
        pausePayloadJson: null,
      }),
    ).toBe(true);
    expect(row()).toMatchObject({ status: "cancelled", owner: "operador" });
  });
});
