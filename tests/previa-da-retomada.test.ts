import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isDeepStrictEqual } from "node:util";
import { ConversationRuntime } from "../src/conversation/runtime.js";
import { openStateDatabase } from "../src/state/index.js";
import { cellHash } from "../src/workflow/cache.js";
import { previewResume, workflowPreviewHandler } from "../src/workflow/cache-preview.js";
import { durableFromRow } from "../src/workflow/durable-view.js";
import { OrchestrationChildRuntime } from "../src/workflow/orchestration-runtime.js";
import { productionOwnershipStore } from "../src/workflow/ownership-store.js";
import { buildResumeIdentity } from "../src/workflow/resume-identity.js";
import { buildWorkflowIdentity } from "../src/workflow/resume-diagnostic.js";
import { confirmResumeRecord, prepareResumeRecord } from "../src/workflow/resume-record.js";
import {
  MAX_ROUTE_PIVOTS_PER_RUN,
  pivotResume,
  type RouteOverride,
} from "../src/workflow/route-override.js";
import type { TierMap } from "../src/workflow/tiers.js";
import { validateSpec } from "../src/workflow/schema.js";
import { isValidationError } from "../src/workflow/types.js";

const runId = "previa";
const marker = "marcador-privado";
const original = { provider: "original", model: marker };
const suggestion = { provider: "envelope", model: "alternativo" };
const explicit = { model: "escolhido" };
const spec = {
  meta: { name: "exemplo" },
  nodes: [
    { id: "busca", type: "agent", prompt: marker, ...original },
    { id: "leitura", type: "call", tool: "read_file", args: { path: marker } },
    { id: "cita", type: "agent", prompt: "${busca}" },
    { id: "resume", type: "agent", prompt: "fim", depends_on: ["cita"] },
  ],
};
const authorization = {
  runId,
  steps: spec.nodes.map(({ id }) => ({
    stepId: id,
    childId: marker + id,
    attempt: 0,
    obligation: marker,
    destination: marker,
    permissions: [marker],
  })),
};
const auth = JSON.stringify(authorization);
const close: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const fn of close.splice(0)) fn();
});

function prepared({
  tokenBudget = 100,
  pivots = 0,
  reason = "route_fault",
  suggested = suggestion,
  raw = JSON.stringify(spec),
  args = '{"id":9007199254740993,"score":1.0}',
}: {
  tokenBudget?: number;
  pivots?: number;
  reason?: string;
  suggested?: typeof suggestion | null;
  raw?: string;
  args?: string;
} = {}) {
  const home = mkdtempSync(join(tmpdir(), "lohra-previa-"));
  writeFileSync(join(home, "arquivo"), marker);
  const connection = openStateDatabase(join(home, "estado.db"));
  const { database } = connection;
  close.push(() => {
    connection.close();
    rmSync(home, { recursive: true, force: true });
  });
  const now = 10;
  const store = productionOwnershipStore(database, { holder: "mac", now: () => now });
  const { repository, locks, holder } = store;
  const fence = locks.acquireRunLease(runId, holder, now, store.ttl);
  if (fence === null) throw new Error("lease");
  const pause = {
    checkpoint: {
      ...original,
      error_kind: "auth_failed",
      node_id: "busca",
      suggested_route: suggested,
    },
    pivots: Array.from({ length: pivots }, () => explicit),
    attempts: 1,
  };
  const own = { holder, fence, now };
  expect(
    repository.putRunState(runId, {
      ...own,
      name: "exemplo",
      owner: "dono",
      status: "paused",
      pauseReason: reason,
      pausePayloadJson: JSON.stringify(pause),
      specJson: raw,
      argsJson: args,
      tokenBudget,
      tainted: false,
      progressJson: null,
      auditSegmentId: "anterior",
      updatedAt: now,
    }),
  ).toBe(true);
  const key = cellHash(
    ["exemplo", null],
    ["busca", "agent", marker, null, original.model, null, original.provider, null, null],
  );
  expect(
    repository.putCacheCellWithCost(runId, key, "busca", JSON.stringify(marker), "complete", own, {
      tokensIn: 2,
      tokensOut: 3,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
    }),
  ).toBe(true);
  function row() {
    const value = repository.getRunState(runId);
    if (!value) throw new Error("linha ausente");
    return value;
  }
  function seed(pending = false, tiers: TierMap = {}, authorizationJson = auth) {
    const built = buildWorkflowIdentity({ row: row(), tiers, authorizationJson });
    if (!built.ok) throw new Error(built.reason);
    expect(built.identity.steps[0]?.attempt).toBe(1);
    expect(JSON.stringify(built)).not.toContain(marker);
    const entry = { identity: built.identity, attempt: 1, reason: null };
    expect(prepareResumeRecord(store, runId, own.fence, entry).status).toBe("ok");
    if (!pending) expect(confirmResumeRecord(store, runId, own.fence, entry).status).toBe("ok");
    return built.identity;
  }
  const preview = async (
    route?: RouteOverride,
    authorizationJson?: string,
    tiers: TierMap = {},
  ) => {
    const input = {
      database,
      repository,
      locks,
      runId,
      tiers,
      now,
      ...(route ? { route } : {}),
      ...(authorizationJson === undefined ? {} : { authorizationJson }),
    };
    const result = await previewResume(input);
    if ("error" in result) throw new Error(result.error);
    expect(JSON.stringify(result)).not.toContain(marker);
    return result;
  };
  function release() {
    expect(locks.releaseRunLeaseAtFence(runId, holder, own.fence)).toBe(true);
  }
  return { home, database, repository, locks, preview, row, seed, pause, release, store, fence };
}

describe("decisão de retomada na prévia #1311", () => {
  it.each([
    ["automática", 0, "route_fault", suggestion, undefined, "route_envelope"],
    ["última automática", 2, "route_fault", suggestion, undefined, "route_envelope"],
    ["explícita vence sugestão", 0, "route_fault", suggestion, explicit, "operator"],
    ["sem sugestão", 0, "route_fault", null, undefined, "base"],
    ["outra pausa", 0, "manual", suggestion, undefined, "base"],
    ["sem pivô no teto", MAX_ROUTE_PIVOTS_PER_RUN, "route_fault", suggestion, undefined, "base"],
    ["recusa no teto", MAX_ROUTE_PIVOTS_PER_RUN, "route_fault", suggestion, explicit, "refused"],
  ] as const)(
    "%s coincide com pivotResume e mantém o contrato do cache",
    async (_, pivots, reason, suggested, route, channel) => {
      const p = prepared({ pivots, reason, suggested });
      p.release();
      const view = durableFromRow(p.row());
      const checked = validateSpec(view.spec);
      if (isValidationError(checked)) throw new Error(checked.message);
      const actual = pivotResume(
        checked,
        { resumeRunId: runId, tiers: {}, ...(route ? { routeOverride: route } : {}) },
        { pivots: view.pivots, pauseReason: view.pause_reason, checkpoint: view.checkpoint },
      );
      expect(actual.ok ? (actual.override?.channel ?? "base") : "refused").toBe(channel);
      const result = await p.preview(route);
      expect(result).toMatchObject({
        route_applied: route !== undefined,
        pivots_used: pivots,
        cells_replayed: route ? 0 : 1,
        tokens_saved: route ? 0 : 5,
        resume_decision: {
          route: {
            channel,
            pivots_used: pivots,
            authorized: channel === "base" ? null : actual.ok,
          },
          status: actual.ok ? "insufficient" : "refused",
          reason: actual.ok ? "absent" : "pivot_limit",
        },
      });
    },
  );

  it.each([undefined, explicit])(
    "adapta a rota %j sem tomar replay como entrega",
    async (route) => {
      const p = prepared();
      const base = p.seed();
      p.release();
      const result = await p.preview(route, auth);
      expect(result).toMatchObject({
        resume_decision: {
          status: "adapted",
          steps: [
            { node_id: base.steps[0]?.stepId, status: "adapted", reason: "route", recheck: true },
            { status: "equivalent", reason: null, recheck: false },
            { status: "equivalent", reason: "dependency", recheck: true },
            { status: "equivalent", reason: "dependency", recheck: true },
          ],
        },
      });
    },
  );

  it("registra equivalência só sob autorização completa, sem aceitar contexto da ferramenta", async () => {
    const p = prepared({ suggested: null });
    p.seed();
    p.release();
    expect(await p.preview(undefined, auth)).toMatchObject({
      resume_decision: { status: "equivalent" },
    });
    expect(await p.preview()).toMatchObject({
      resume_decision: { status: "insufficient", reason: "missing_authorization" },
    });
    const handler = workflowPreviewHandler(p.database, p.home);
    const response = await handler({ run_id: runId, authorizationJson: auth });
    expect(JSON.parse(response)).toMatchObject({
      ok: true,
      resume_decision: { status: "insufficient", reason: "missing_authorization" },
    });
    expect(response).not.toContain(marker);
    for (const invalid of [
      { ...authorization, runId: "outro" },
      { ...authorization, steps: authorization.steps.slice(1) },
      {
        ...authorization,
        steps: authorization.steps.map((s) => ({ ...s, permissions: undefined })),
      },
      { ...authorization, steps: authorization.steps.map((s) => ({ ...s, attempt: -1 })) },
      { ...authorization, steps: authorization.steps.map((s) => ({ ...s, childId: "igual" })) },
    ]) {
      expect(await p.preview(undefined, JSON.stringify(invalid))).toMatchObject({
        resume_decision: { status: "insufficient" },
      });
    }
  });

  it.each(["destination", "permissions", "childId", "attempt", "obligation"])(
    "um pivô não autoriza trocar %s",
    async (field) => {
      const p = prepared();
      p.seed();
      p.release();
      const replacement = field === "attempt" ? 1 : field === "permissions" ? ["outra"] : "outro";
      const next = JSON.stringify({
        ...authorization,
        steps: authorization.steps.map((s, i) => (i === 0 ? { ...s, [field]: replacement } : s)),
      });
      expect(await p.preview(explicit, next)).toMatchObject({
        resume_decision: {
          status: "diverged",
          steps: [
            { status: "diverged", reason: field, recheck: true },
            { recheck: false },
            { recheck: true },
            { recheck: true },
          ],
        },
      });
    },
  );

  it("não concede ao pivô a troca de rota que já aconteceu antes dele", async () => {
    const p = prepared();
    p.seed();
    p.database
      .prepare("UPDATE workflow_run_state SET spec_json=? WHERE run_id=?")
      .run(JSON.stringify(spec).replace('"original"', '"intermediario"'), runId);
    p.release();
    expect(await p.preview(explicit, auth)).toMatchObject({
      resume_decision: { status: "diverged", reason: "route" },
    });
  });

  it("mantém os números originais da linha e rejeita argumentos ambíguos", async () => {
    const p = prepared({ suggested: null });
    p.seed();
    p.release();
    for (const [raw, status] of [
      ['{"score":1.0,"id":9007199254740993}', "equivalent"],
      ['{"score":1,"id":9007199254740993}', "diverged"],
      ['{"score":1.0,"id":9007199254740992}', "diverged"],
      ['{"score":1.0,"id":9007199254740993,"id":0}', "insufficient"],
      [null, "insufficient"],
    ] as const) {
      p.database
        .prepare("UPDATE workflow_run_state SET args_json=? WHERE run_id=?")
        .run(raw, runId);
      expect(await p.preview(undefined, auth)).toMatchObject({ resume_decision: { status } });
    }
  });

  it("explica registro pendente, parcial e de versão incompatível sem mudar o replay", async () => {
    const p = prepared();
    p.seed(true);
    p.release();
    expect(await p.preview(undefined, auth)).toMatchObject({
      cells_replayed: 1,
      resume_decision: { status: "insufficient", reason: "pending" },
    });
    for (const [record, reason] of [
      [{ version: 2 }, "unknown_version"],
      [{ version: 1 }, "invalid_record"],
    ] as const) {
      p.database
        .prepare("UPDATE workflow_run_state SET pause_payload_json=? WHERE run_id=?")
        .run(JSON.stringify({ ...p.pause, resume_record: record }), runId);
      expect(await p.preview(undefined, auth)).toMatchObject({
        cells_replayed: 1,
        resume_decision: { status: "insufficient", reason },
      });
    }
  });

  it("liga a etapa ao índice do cache sem confundir ordem declarada e de execução", async () => {
    const raw = JSON.stringify({ ...spec, nodes: [...spec.nodes].reverse() });
    const p = prepared({ raw });
    const base = p.seed();
    p.release();
    const result = await p.preview(undefined, auth);
    expect(result.nodes.map((n) => n.node_id)).toEqual(["leitura", "busca", "cita", "resume"]);
    expect(result.resume_decision.steps).toMatchObject([
      { node_id: base.steps[0]?.stepId, node_index: 3, reason: "dependency" },
      { node_id: base.steps[1]?.stepId, node_index: 2, reason: "dependency" },
      { node_id: base.steps[2]?.stepId, node_index: 0, reason: null },
      { node_id: base.steps[3]?.stepId, node_index: 1, reason: "route" },
    ]);
  });

  it("distingue o pivô de um estágio da mudança de argumento no mesmo pipeline", async () => {
    const pipeline = {
      id: "busca",
      type: "pipeline",
      items: ["x"],
      stages: [{ prompt: "${item}", ...original }, { prompt: "fim" }],
    };
    const raw = JSON.stringify({ ...spec, nodes: [pipeline, ...spec.nodes.slice(1)] }).replace(
      '"x"',
      "9007199254740993",
    );
    const p = prepared({ raw });
    p.seed();
    p.release();
    expect((await p.preview(undefined, auth)).resume_decision).toMatchObject({
      status: "adapted",
      reason: "route",
    });
    p.database
      .prepare("UPDATE workflow_run_state SET spec_json=? WHERE run_id=?")
      .run(raw.replace("9007199254740993", "9007199254740992"), runId);
    expect((await p.preview(undefined, auth)).resume_decision).toMatchObject({
      status: "diverged",
      reason: "parameters",
    });
  });

  it("distingue a política efetiva e a troca de ferramenta, mesmo com uma rota permitida", async () => {
    const p = prepared();
    p.seed();
    p.release();
    p.database.prepare("UPDATE workflow_run_state SET tainted=1 WHERE run_id=?").run(runId);
    expect((await p.preview(undefined, auth)).resume_decision).toMatchObject({
      status: "diverged",
      reason: "permissions",
    });
    p.database
      .prepare("UPDATE workflow_run_state SET tainted=0,spec_json=? WHERE run_id=?")
      .run(JSON.stringify(spec).replace('"read_file"', '"web_fetch"'), runId);
    const verdict = (await p.preview(undefined, auth)).resume_decision;
    expect(verdict.status).toBe("diverged");
    expect(verdict.steps[0]).toMatchObject({ status: "adapted", reason: "route" });
    expect(verdict.steps[1]).toMatchObject({ status: "diverged", reason: "tool" });
  });

  it("um acerto no cache não substitui evidência anterior que exige verificação", async () => {
    const p = prepared();
    const decision = buildResumeIdentity(
      JSON.stringify({
        version: 1,
        runId,
        steps: [
          {
            ...authorization.steps[0],
            operation: "agent",
            tool: null,
            parameters: {},
            attempt: 1,
            dependsOn: [],
            route: original,
          },
        ],
        completions: [
          { runId, stepId: "busca", childId: marker + "busca", attempt: 1, evidence: marker },
        ],
      }),
    );
    if (!decision.ok) throw new Error(decision.reason);
    const entry = { identity: decision.identity, attempt: 1, reason: null };
    expect(prepareResumeRecord(p.store, runId, p.fence, entry).status).toBe("ok");
    expect(confirmResumeRecord(p.store, runId, p.fence, entry).status).toBe("ok");
    p.release();
    expect(await p.preview(undefined, auth)).toMatchObject({
      cells_replayed: 1,
      resume_decision: { status: "insufficient", reason: "missing_evidence" },
    });
  });

  it("informa o limite de comparação de um template aninhado", async () => {
    const raw = JSON.stringify({
      ...spec,
      nodes: [{ id: "busca", type: "workflow", ref: marker }, ...spec.nodes.slice(1)],
    });
    const p = prepared({ raw });
    p.seed();
    p.release();
    expect((await p.preview(undefined, auth)).resume_decision).toMatchObject({
      status: "insufficient",
      reason: "nested_workflow",
    });
  });

  it("preserva a recusa de uma execução ocupada", async () => {
    const p = prepared();
    p.database.prepare("UPDATE workflow_run_state SET status='running' WHERE run_id=?").run(runId);
    const result = await previewResume({
      runId,
      database: p.database,
      repository: p.repository,
      locks: p.locks,
      tiers: {},
      now: 10,
    });
    expect("error" in result && result.error).toContain("another process");
  });
  it("usa um só retrato sem despacho, aquisição, gravação ou mudança de orçamento", async () => {
    const p = prepared();
    p.seed();
    p.release();
    const reads = vi.spyOn(p.repository, "getRunState");
    const trap = () => {
      throw new Error("efeito indevido");
    };
    const calls = [
      vi.spyOn(ConversationRuntime.prototype, "runTurn").mockImplementation(trap),
      vi.spyOn(OrchestrationChildRuntime.prototype, "spawn").mockImplementation(trap),
      vi.spyOn(OrchestrationChildRuntime.prototype, "callTool").mockImplementation(trap),
      vi.spyOn(globalThis, "fetch").mockImplementation(trap),
      vi.spyOn(p.locks, "acquireRunLease").mockImplementation(trap),
      vi.spyOn(p.repository, "putCacheCellWithCost").mockImplementation(trap),
    ];
    function snapshot() {
      return {
        tables: p.database.serialize(),
        changes: p.database.prepare("SELECT total_changes() AS n").get(),
        files: readdirSync(p.home).map((path) => [path, readFileSync(join(p.home, path))]),
      };
    }
    const before = snapshot();
    const result = await p.preview(undefined, auth);
    expect(result.nodes).toContainEqual(expect.objectContaining({ outcome: "would_call" }));
    expect(result.leaves_to_spawn).toBeGreaterThan(0);
    expect(await p.preview(undefined, auth)).toEqual(result);
    expect(reads).toHaveBeenCalledTimes(2);
    for (const spy of calls) expect(spy).not.toHaveBeenCalled();
    expect(isDeepStrictEqual(snapshot(), before)).toBe(true);
  });
});

const initialTiers = {
  execution: "small",
  small: { provider: "p", model: "a", effort: "low" },
} as const;
const changedTiers = [
  ["model", { model: "b" }, "route"],
  ["provider", { provider: "q" }, "route"],
  ["effort", { effort: "high" }, "parameters"],
] as const;
const noModel = [
  { type: "call", tool: "read_file", args: { path: marker } },
  { type: "checkpoint", prompt: marker },
  {
    type: "escalate",
    when: { field_true: { path: "${args.flag}" } },
    kind: "revisao",
    summary: marker,
  },
];
const body = { prompt: marker };
const modelSteps = [
  { type: "agent", ...body },
  { type: "parallel", branches: ["a"] },
  { type: "pipeline", items: ["a"], stages: [{ ...body, model: "fixo" }, body] },
  { type: "loop_until_dry", body, max_rounds: 1, stop_after_k_empty: 1 },
  { type: "verify", finding: marker, skeptics: 1 },
  { type: "judge_panel", attempts: ["a"], judges: 1, synthesize: body },
  { type: "gate", body, validator: marker },
  { type: "completeness_check", task: marker, results: "a" },
  { type: "switch", value: "${args.flag}", cases: { true: body, false: null } },
  { type: "loop", body, until: { field_true: { path: "${last.ok}" } }, max_rounds: 1 },
];

function tierPlan(operations: readonly Readonly<Record<string, unknown>>[]) {
  const nodes = operations.map((op, i) => ({ ...op, id: "n" + String(i) }));
  const grants = JSON.stringify({
    runId,
    steps: nodes.map(({ id }) => ({
      stepId: id,
      childId: "filho-" + id,
      attempt: 0,
      obligation: marker,
      destination: null,
      permissions: ["read"],
    })),
  });
  const p = prepared({
    raw: JSON.stringify({ meta: spec.meta, nodes }),
    suggested: null,
    args: '{"flag":true}',
  });
  p.seed(false, initialTiers, grants);
  p.release();
  return async (tiers: TierMap, authorized = true) =>
    (await p.preview(undefined, authorized ? grants : undefined, tiers)).resume_decision;
}

describe("alcance do tier de execução na decisão #1311", () => {
  it.each(changedTiers)(
    "ignora %s em call, checkpoint e escalate independentes",
    async (_, change) => {
      const decide = tierPlan(noModel);
      const tiers = { ...initialTiers, small: { ...initialTiers.small, ...change } };
      expect(await decide(tiers)).toMatchObject({
        status: "equivalent",
        reason: null,
        steps: noModel.map(() => ({ status: "equivalent", reason: null, recheck: false })),
      });
      expect(await decide(tiers, false)).toMatchObject({
        status: "insufficient",
        reason: "missing_authorization",
      });
    },
  );

  it.each(changedTiers)(
    "propaga a troca de %s só aos dependentes dos nós com modelo",
    async (_, change, reason) => {
      const dependent = noModel.map((op) => ({ ...op, depends_on: ["n0"] }));
      const decide = tierPlan([...modelSteps, ...dependent, ...noModel]);
      const result = await decide({ ...initialTiers, small: { ...initialTiers.small, ...change } });
      expect(result.status).toBe("diverged");
      expect(result.steps).toMatchObject([
        ...modelSteps.map(() => ({ status: "diverged", reason, recheck: true })),
        ...dependent.map(() => ({ status: "equivalent", reason: "dependency", recheck: true })),
        ...noModel.map(() => ({ status: "equivalent", reason: null, recheck: false })),
      ]);
    },
  );

  it("ignora o tier padrão quando os modelos são explícitos ou o plano não contém folhas", async () => {
    const decide = tierPlan([
      { type: "agent", ...body, model: "fixo" },
      { type: "pipeline", items: ["a"], stages: [{ ...body, model: "fixo" }] },
      { type: "parallel", branches: [] },
      { type: "pipeline", items: [], stages: [body] },
      { type: "pipeline", items: ["a"], stages: [] },
      { type: "judge_panel", attempts: [], judges: 1, synthesize: body },
      { type: "switch", value: "${args.flag}", cases: { true: null, false: null } },
    ]);
    const result = await decide({});
    expect(result.status).toBe("equivalent");
    expect(result.steps.every((s) => !s.recheck)).toBe(true);
  });

  it("mantém a resolução por estágio e não atribui uma rota do contêiner ao template", async () => {
    const raw = JSON.stringify({
      ...spec,
      nodes: [{ id: "busca", type: "workflow", ref: marker }, ...spec.nodes.slice(1)],
    });
    const p = prepared({ raw, suggested: null });
    p.seed(false, initialTiers);
    p.release();
    expect((await p.preview(undefined, auth, {})).resume_decision).toMatchObject({
      status: "insufficient",
      reason: "nested_workflow",
    });
    const decide = tierPlan([
      { type: "pipeline", items: ["a"], stages: [{ ...body, tier: "medium" }] },
    ]);
    expect((await decide({ execution: "small", small: { model: "novo" } })).status).toBe(
      "equivalent",
    );
    expect((await decide({ ...initialTiers, medium: { model: "novo" } })).status).toBe("diverged");
  });
});

describe("grupos na prévia #1311", () => {
  const changedModel = { ...initialTiers, small: { ...initialTiers.small, model: "novo" } };
  const stable = { status: "equivalent", reason: null, recheck: false };
  const dependent = { status: "equivalent", reason: "dependency", recheck: true };

  function group(operation: Record<string, unknown>, items: unknown = ["a"]) {
    const nodes = [
      { id: "busca", ...operation },
      { id: "leitura", type: "checkpoint", prompt: "rever", depends_on: ["busca"] },
    ];
    const context = { runId, steps: authorization.steps.slice(0, 2) };
    const grants = JSON.stringify(context);
    const p = prepared({
      raw: JSON.stringify({ meta: spec.meta, nodes }),
      args: JSON.stringify({ items, stages: [body] }),
      tokenBudget: 20_000,
      reason: "manual",
    });
    const identity = p.seed(false, initialTiers, grants);
    p.release();
    return { ...p, context, grants, identity };
  }

  function pipeline(stages: unknown, items: unknown = ["a"]) {
    return group({ type: "pipeline", items, stages });
  }

  it.each([
    [null, { toString: null }, 1],
    ["x", "x", { toString: null }],
  ])(
    "sinaliza a conversão inválida de um laço sem iteração com prompt %j",
    async (prompt, rounds, stopAfter) => {
      const loop = { type: "loop_until_dry", body, max_rounds: 1, stop_after_k_empty: 1 };
      const p = group(loop);
      const nodes = [
        {
          id: "busca",
          ...loop,
          body: { ...body, prompt },
          max_rounds: rounds,
          stop_after_k_empty: stopAfter,
        },
        { id: "leitura", type: "checkpoint", prompt: "rever", depends_on: ["busca"] },
      ];
      p.database
        .prepare("UPDATE workflow_run_state SET spec_json=? WHERE run_id=?")
        .run(JSON.stringify({ meta: spec.meta, nodes }), runId);
      const before = p.database.serialize();
      for (const tiers of [initialTiers, changedModel]) {
        const invalid = { status: "insufficient", reason: "invalid_decision" };
        expect(await p.preview(undefined, p.grants, tiers)).toMatchObject({
          engine_faults: 1,
          leaves_to_spawn: 0,
          resume_decision: { ...invalid, steps: [invalid, invalid] },
        });
      }
      expect(p.database.serialize().equals(before)).toBe(true);
    },
  );

  it("distingue erro prévio em judges de divergência do modelo ou da dependência", async () => {
    const panel = { type: "judge_panel", attempts: ["a"], synthesize: null };
    const p = group({ ...panel, judges: 1 });
    const nodes = [
      { id: "busca", ...panel, judges: { toString: null } },
      { id: "leitura", type: "checkpoint", prompt: "rever", depends_on: ["busca"] },
    ];
    p.database
      .prepare("UPDATE workflow_run_state SET spec_json=? WHERE run_id=?")
      .run(JSON.stringify({ meta: spec.meta, nodes }), runId);
    const before = p.database.serialize();
    const invalid = { status: "insufficient", reason: "invalid_decision" };
    for (const tiers of [initialTiers, changedModel]) {
      expect(await p.preview(undefined, p.grants, tiers)).toMatchObject({
        engine_faults: 1,
        leaves_to_spawn: 0,
        resume_decision: { ...invalid, steps: [invalid, invalid] },
      });
    }
    expect((await p.preview(undefined, undefined, changedModel)).resume_decision).toMatchObject({
      status: "insufficient",
      reason: "missing_authorization",
    });
    expect(p.database.serialize().equals(before)).toBe(true);
  });

  it.each([
    ["nulo", null],
    ["objeto", body],
    ["referência a uma lista", "${args.stages}"],
    ["lista vazia", []],
  ] as const)(
    "stages como %s não dá rota ao pipeline nem afeta o dependente",
    async (_, stages) => {
      const p = pipeline(stages);
      for (const [, change] of changedTiers) {
        const tiers = { ...initialTiers, small: { ...initialTiers.small, ...change } };
        const result = await p.preview(undefined, p.grants, tiers);
        expect(result).toMatchObject({
          leaves_to_spawn: 0,
          engine_faults: 0,
          resume_decision: { status: "equivalent", reason: null, steps: [stable, stable] },
        });
      }
      expect(p.identity.steps[0]?.route).toBeNull();
      expect((await p.preview(undefined, undefined, changedModel)).resume_decision).toMatchObject({
        status: "insufficient",
        reason: "missing_authorization",
      });
    },
  );

  it("aplica o pivô explícito ao estágio com modelo próprio e propaga a reavaliação", async () => {
    const p = pipeline([{ ...body, ...original }], "${args.items}");
    const prior = await p.preview(undefined, p.grants, changedModel);
    expect(prior.resume_decision.steps).toMatchObject([stable, stable]);
    const next = await p.preview(explicit, p.grants, changedModel);
    expect(next.resume_decision).toMatchObject({
      route: { channel: "operator" },
      status: "adapted",
      steps: [{ status: "adapted", reason: "route", recheck: true }, dependent],
    });
  });

  it.each([
    { type: "pipeline", items: ["a"], stages: null },
    { type: "pipeline", items: null, stages: [body] },
    { type: "parallel", branches: null },
    { type: "judge_panel", attempts: null, judges: 1, synthesize: body },
  ])("compara as permissões mesmo sem rota aplicável em %j", async (op) => {
    const p = group(op);
    const steps = p.context.steps.map((s, i) => (i === 0 ? { ...s, permissions: [] } : s));
    const result = await p.preview(undefined, JSON.stringify({ runId, steps }), changedModel);
    expect(result.resume_decision).toMatchObject({
      status: "diverged",
      steps: [{ status: "diverged", reason: "permissions", recheck: true }, dependent],
    });
    expect((await p.preview(undefined, undefined, changedModel)).resume_decision).toMatchObject({
      status: "insufficient",
      reason: "missing_authorization",
    });
  });

  describe.each([
    { type: "pipeline", field: "items", stages: [body] },
    { type: "parallel", field: "branches" },
    { type: "judge_panel", field: "attempts", judges: 1, synthesize: body },
  ])("$type ($field)", ({ field, ...op }) => {
    it.each([
      ["nulo", null],
      ["booleano", false],
      ["número", 0],
      ["objeto", {}],
      ["objeto com referência", { valores: "${args.items}" }],
      ["texto", "texto"],
      ["interpolação parcial", "lista ${args.items}"],
      ["referências concatenadas", "${args.items}${args.items}"],
      ["lista vazia", []],
    ] as const)("ignora o tier com %s e preserva o dependente", async (_, value) => {
      const p = group({ ...op, [field]: value });
      for (const [, change] of [["igual", {}], ...changedTiers] as const) {
        const tiers = { ...initialTiers, small: { ...initialTiers.small, ...change } };
        expect(await p.preview(undefined, p.grants, tiers)).toMatchObject({
          leaves_to_spawn: 0,
          resume_decision: { status: "equivalent", reason: null, steps: [stable, stable] },
        });
      }
      expect(p.identity.steps[0]?.route).toBeNull();
    });

    it.each([
      ["lista literal", ["a"], [], true],
      ["referência a lista", "${args.items}", ["a"], true],
      ["referência com espaços", " \t${args.items}\n", ["a"], true],
      ["referência a lista vazia", "${args.items}", [], false],
      ["referência a escalar", "${args.items}", false, false],
    ] as const)("mantém a rota possível com %s", async (_, value, items, spawns) => {
      const p = group({ ...op, [field]: value }, items);
      expect(p.identity.steps[0]?.route).not.toBeNull();
      const prior = await p.preview(undefined, p.grants, initialTiers);
      expect(prior.leaves_to_spawn > 0).toBe(spawns);
      expect(prior.resume_decision.steps).toMatchObject([stable, stable]);
      for (const [, change, reason] of changedTiers) {
        const tiers = { ...initialTiers, small: { ...initialTiers.small, ...change } };
        const result = await p.preview(undefined, p.grants, tiers);
        expect(result.leaves_to_spawn > 0).toBe(spawns);
        expect(result.resume_decision).toMatchObject({
          status: "diverged",
          steps: [{ status: "diverged", reason, recheck: true }, dependent],
        });
      }
    });
  });
});
