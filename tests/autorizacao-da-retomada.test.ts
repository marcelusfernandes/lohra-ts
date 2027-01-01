import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { composeSessionTools, createSessionToolBase } from "../src/commands/session-tools.js";
import { runWithLearnSession } from "../src/learn/index.js";
import { openStateDatabase, SessionRepository } from "../src/state/index.js";
import { diagnoseResume } from "../src/workflow/resume-diagnostic.js";
import { durableFromRow } from "../src/workflow/durable-view.js";
import { topologicalOrder } from "../src/workflow/graph.js";
import { childIdentity, sealReceipt } from "../src/workflow/delivery-receipts.js";
import { digest } from "../src/workflow/resume-identity-json.js";
import { validateSpec } from "../src/workflow/schema.js";
import { isValidationError } from "../src/workflow/types.js";
import { productionOwnershipStore } from "../src/workflow/ownership-store.js";
import { buildHostWorkflowIdentity } from "../src/workflow/resume-host.js";
import { confirmResumeRecord, prepareResumeRecord } from "../src/workflow/resume-record.js";
import { loadPolicy, TaintTracker } from "../src/workflow/sandbox.js";
import { OPERATOR_POLICY_FILE, WorkflowService } from "../src/workflow/service.js";
import type { PreviewResult } from "../src/workflow/cache-preview.js";

const runId = "exemplo-previa";
const origin = "sessao-ficticia-origem";
const other = "sessao-ficticia-outra";
const marker = "dado-ficticio-confidencial";
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

type TestNode = Readonly<Record<string, unknown>> & { readonly id: string };

function fixture(withDelivery = false, nodes?: readonly TestNode[]) {
  const home = mkdtempSync(join(tmpdir(), "lohra-scope-preview-"));
  const file = join(home, "entrada.txt");
  const policyFile = join(home, OPERATOR_POLICY_FILE);
  writeFileSync(file, marker);
  setPolicy(withDelivery ? "rw" : "ro");
  const connection = openStateDatabase(join(home, "estado.db"));
  cleanups.push(() => {
    connection.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { database } = connection;
  const sessions = new SessionRepository(database);
  sessions.createSession({ id: origin, cwd: home });
  sessions.createSession({ id: other, cwd: home });
  const now = 10;
  const store = productionOwnershipStore(database, { holder: "processo-ficticio", now: () => now });
  const acquired = store.locks.acquireRunLease(runId, store.holder, now, store.ttl);
  if (acquired === null) throw new Error("posse ausente");
  const fence = acquired;
  const spec = {
    meta: {
      name: "autorizacao",
      ...(withDelivery
        ? {
            contracts: {
              children: [{ node: "resumo", path: file, required: true, verify: "text" }],
            },
          }
        : {}),
    },
    nodes: nodes ?? [
      { id: "ler", type: "call", tool: "read_file", args: { path: "${args.path}" } },
      {
        id: "resumo",
        type: "agent",
        prompt: "${ler}",
        model: "modelo-ficticio",
        tool_less: !withDelivery,
      },
      { id: "conferir", type: "checkpoint", prompt: marker, depends_on: ["resumo"] },
    ],
  };
  const args = { path: file };
  const segmentId = "segmento-ficticio";
  const validated = validateSpec(spec);
  if (isValidationError(validated)) throw new Error(validated.message);
  const parsed = validated;
  const producer = parsed.node("resumo");
  if (!producer) throw new Error("produtor ausente");
  const receipt = sealReceipt({
    ...childIdentity(parsed, args, origin, home, runId)(producer, file),
    version: 1,
    required: true,
    verify: "text",
    status: "validated",
    cost: "measured",
    segment: digest("segmentId", segmentId),
    source_segment: digest("segmentId", segmentId),
    sub_id: "filho-ficticio-validado",
    attempt: 2,
    turn: 1,
    cell: digest("cell", "ficticia"),
    response: digest("response", marker),
    physical: digest("physical", "ficticia"),
    sha256: digest("sha256", marker),
  });
  expect(
    store.repository.putRunState(runId, {
      name: "autorizacao",
      owner: store.holder,
      status: "paused",
      pauseReason: "manual",
      pausePayloadJson: JSON.stringify({
        attempts: 1,
        ...(withDelivery ? { child_receipts: [receipt] } : {}),
      }),
      specJson: JSON.stringify(spec),
      argsJson: JSON.stringify(args),
      tokenBudget: 200,
      tainted: false,
      progressJson: null,
      auditSegmentId: segmentId,
      updatedAt: now,
      now,
      fence,
      holder: store.holder,
    }),
  ).toBe(true);
  const forbidden = () => {
    throw new Error("efeito real na prévia");
  };
  const runtime = {
    spawn: vi.fn(forbidden),
    collect: vi.fn(forbidden),
    steer: vi.fn(forbidden),
    cancel: vi.fn(forbidden),
    callTool: vi.fn(forbidden),
  };
  const taintTracker = new TaintTracker();
  const workflow = new WorkflowService({ runtime, homeRoot: home, taintTracker });
  const base = createSessionToolBase(database, {});
  const tools = composeSessionTools({
    base,
    home,
    cwd: home,
    environment: {},
    sessions,
    workflowService: workflow,
    orchestrationHandlers: {},
    visionRunner: { complete: vi.fn(forbidden), close: vi.fn(forbidden) },
    visionModel: "visao-ficticia",
    supportsVision: false,
  });

  function setPolicy(mode: "ro" | "rw" | "none") {
    writeFileSync(
      policyFile,
      JSON.stringify({ fs_allow: mode === "none" ? [] : [{ path: home, mode }] }),
    );
  }
  function row() {
    const value = store.repository.getRunState(runId);
    if (!value) throw new Error("linha ausente");
    return value;
  }
  const host = {
    sessionId: origin,
    home,
    toolNames: tools.toolNames,
    get policy() {
      return loadPolicy(policyFile);
    },
  };
  function confirm() {
    const built = buildHostWorkflowIdentity({ row: row(), tiers: {}, host });
    if (!built.ok) throw new Error(built.reason);
    const entry = { identity: built.identity, attempt: 1, reason: null };
    expect(prepareResumeRecord(store, runId, fence, entry).status).toBe("ok");
    expect(confirmResumeRecord(store, runId, fence, entry).status).toBe("ok");
    expect(store.locks.releaseRunLeaseAtFence(runId, store.holder, fence)).toBe(true);
    return built.identity;
  }
  function decide(model: string) {
    const snapshot = row();
    return diagnoseResume({
      row: snapshot,
      view: durableFromRow(snapshot),
      spec: parsed,
      order: topologicalOrder(parsed),
      host,
      tiers: {},
      route: { model },
    });
  }
  async function preview(args: Readonly<Record<string, unknown>> = {}) {
    const raw = await tools.dispatch("workflow_preview", { run_id: runId, ...args });
    for (const value of [origin, other, marker, file, "modelo-ficticio"])
      expect(raw).not.toContain(value);
    return JSON.parse(raw) as PreviewResult;
  }
  async function read(args: Readonly<Record<string, unknown>> = {}) {
    return (await preview(args)).resume_decision;
  }
  function unchanged(before: Buffer) {
    expect(database.serialize().equals(before)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(marker);
    for (const fn of Object.values(runtime)) expect(fn).not.toHaveBeenCalled();
  }
  return {
    confirm,
    database,
    decide,
    preview,
    read,
    row,
    spec,
    setPolicy,
    taintTracker,
    unchanged,
  };
}

describe("autorização de retomada na ferramenta da sessão #1377", () => {
  it.each([
    [null, { toString: null }, 1],
    ["x", "x", { toString: null }],
  ])(
    "explica a conversão inválida do laço com prompt %j antes de qualquer folha",
    async (prompt, rounds, stopAfter) => {
      const p = fixture();
      p.confirm();
      const invalidLoop = {
        id: "resumo",
        type: "loop_until_dry",
        model: "modelo-ficticio",
        body: { prompt },
        max_rounds: rounds,
        stop_after_k_empty: stopAfter,
      };
      const nodes = p.spec.nodes.map((node) => (node.id === "resumo" ? invalidLoop : node));
      p.database
        .prepare("UPDATE workflow_run_state SET spec_json = ? WHERE run_id = ?")
        .run(JSON.stringify({ ...p.spec, nodes }), runId);
      const before = p.database.serialize();
      const invalid = { status: "insufficient", reason: "invalid_decision" };
      for (const route of [undefined, { model: "pivo-ficticio" }]) {
        const preview = await runWithLearnSession(origin, () => p.preview({ route }));
        expect(preview).toMatchObject({
          engine_faults: 1,
          leaves_to_spawn: 0,
          resume_decision: { ...invalid, steps: [invalid, invalid, invalid] },
        });
      }
      p.unchanged(before);
    },
  );

  it("autoriza o pivô da sessão de origem e mantém o vínculo em turnos intercalados", async () => {
    const p = fixture();
    p.confirm();
    const before = p.database.serialize();
    let unblock: () => void = () => {
      throw new Error("barreira ausente");
    };
    const barrier = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const rightful = runWithLearnSession(origin, async () => {
      await barrier;
      return await p.read({ route: { model: "modelo-pivo" } });
    });
    const unbound = await p.read({ session_id: origin });
    const unrelated = await runWithLearnSession(other, () =>
      p.read({ session_id: origin, authorizationJson: { sessionId: origin } }),
    );
    unblock();
    expect(unbound).toMatchObject({ status: "insufficient", reason: "missing_authorization" });
    expect(unrelated).toMatchObject({ status: "insufficient", reason: "unverified_origin" });
    expect(await rightful).toMatchObject({
      status: "adapted",
      reason: "route",
      steps: [
        { status: "equivalent", recheck: false },
        { status: "adapted", reason: "route", recheck: true },
        { status: "equivalent", reason: "dependency", recheck: true },
      ],
    });
    p.unchanged(before);
  });

  it("preserva a obrigação e a tentativa do recibo M07 no pivô da sessão", async () => {
    const p = fixture(true);
    const identity = p.confirm();
    expect(identity.steps[1]?.attempt).toBe(2);
    const before = p.database.serialize();
    const route = { model: "pivo-ficticio" };
    const preview = await runWithLearnSession(origin, () => p.read({ route }));
    expect(preview).toEqual(p.decide(route.model));
    expect(preview).toMatchObject({
      status: "adapted",
      reason: "route",
      steps: [{ recheck: false }, { reason: "route" }, { reason: "dependency" }],
    });
    p.unchanged(before);
  });

  it("reconhece a restrição atual do host mesmo sem atualizar a linha pausada", async () => {
    const p = fixture();
    p.confirm();
    const before = p.database.serialize();
    p.taintTracker.mark();
    const decision = await runWithLearnSession(origin, () => p.read());
    expect(decision).toMatchObject({ status: "diverged", reason: "permissions" });
    p.unchanged(before);
  });

  it("distingue mudança de destino, permissão e plano sem afetar etapas independentes", async () => {
    const p = fixture();
    p.confirm();
    const preview = () => runWithLearnSession(origin, () => p.read());
    expect(await preview()).toMatchObject({ status: "equivalent" });

    p.setPolicy("none");
    const afterPolicy = p.database.serialize();
    expect(await preview()).toMatchObject({
      status: "diverged",
      reason: "permissions",
      steps: [
        { reason: "permissions", recheck: true },
        { reason: "dependency", recheck: true },
        { reason: "dependency", recheck: true },
      ],
    });
    p.unchanged(afterPolicy);
    p.setPolicy("ro");

    const originalArgs = p.row().args_json as string;
    p.database
      .prepare("UPDATE workflow_run_state SET args_json = ? WHERE run_id = ?")
      .run(JSON.stringify({ path: "destino-ficticio.txt" }), runId);
    const afterDestination = p.database.serialize();
    expect(await preview()).toMatchObject({ status: "diverged", reason: "destination" });
    p.unchanged(afterDestination);

    const changed = {
      ...p.spec,
      nodes: p.spec.nodes.map((node) =>
        node.id === "resumo" ? { ...node, prompt: "parâmetro fictício novo" } : node,
      ),
    };
    p.database
      .prepare("UPDATE workflow_run_state SET args_json = ?, spec_json = ? WHERE run_id = ?")
      .run(originalArgs, JSON.stringify(changed), runId);
    const afterPlan = p.database.serialize();
    expect(await preview()).toMatchObject({
      status: "diverged",
      reason: "parameters",
      steps: [{ recheck: false }, { reason: "parameters" }, { reason: "dependency" }],
    });
    p.unchanged(afterPlan);
  });
});
describe("capacidade efetiva das etapas na prévia #1377", () => {
  const withTools = { prompt: "dados fictícios" };
  const withoutTools = { ...withTools, tool_less: true };
  const switchNode = { type: "switch", value: "${args.path}", otherwise: "a" };
  const loopNode = {
    type: "loop",
    until: { field_true: { path: "${last.ok}" } },
    max_rounds: 1,
  };
  const pipeline = { type: "pipeline", items: ["a"] };
  const dryLoop = { type: "loop_until_dry", max_rounds: 1, stop_after_k_empty: 1 };
  const cases = [
    { label: "agente sem ferramentas", canUse: false, op: { type: "agent", ...withoutTools } },
    {
      label: "laço até secar sem ferramentas",
      canUse: false,
      op: { ...dryLoop, body: withoutTools },
    },
    {
      label: "laço até secar sem iterações",
      canUse: false,
      op: { ...dryLoop, max_rounds: "x", body: withTools },
    },
    { label: "laço sem ferramentas", canUse: false, op: { ...loopNode, body: withoutTools } },
    { label: "laço com ferramentas", canUse: true, op: { ...loopNode, body: withTools } },
    {
      label: "pipeline sem ferramentas",
      canUse: false,
      op: { ...pipeline, stages: [withoutTools, withoutTools] },
    },
    {
      label: "pipeline misto",
      canUse: true,
      op: { ...pipeline, stages: [withoutTools, withTools] },
    },
    {
      label: "estágio inalcançável",
      canUse: false,
      op: { ...pipeline, stages: [withoutTools, { prompt: null }, withTools] },
    },
    {
      label: "pipeline sem itens",
      canUse: false,
      op: { ...pipeline, items: [], stages: [withTools] },
    },
    {
      label: "paralelo sem ferramentas",
      canUse: false,
      op: { type: "parallel", branches: [withoutTools, withoutTools] },
    },
    {
      label: "paralelo misto",
      canUse: true,
      op: { type: "parallel", branches: [withoutTools, withTools] },
    },
    {
      label: "paralelo com referência",
      canUse: true,
      op: { type: "parallel", branches: "${args.items}" },
    },
    { label: "paralelo vazio", canUse: false, op: { type: "parallel", branches: [] } },
    {
      label: "switch sem ferramentas",
      canUse: false,
      op: { ...switchNode, cases: { a: withoutTools, b: null } },
    },
    {
      label: "switch misto",
      canUse: true,
      op: { ...switchNode, cases: { a: withoutTools, b: withTools } },
    },
    {
      label: "gate com validador",
      canUse: true,
      op: { type: "gate", body: withoutTools, validator: "valide a saída" },
    },
    {
      label: "painel com síntese sem ferramentas",
      canUse: true,
      op: { type: "judge_panel", attempts: ["rascunho"], judges: 1, synthesize: withoutTools },
    },
    {
      label: "painel sem tentativas",
      canUse: false,
      op: { type: "judge_panel", attempts: [], judges: 1, synthesize: withTools },
    },
    {
      label: "verificação",
      canUse: true,
      op: { type: "verify", finding: "fato fictício", skeptics: 1 },
    },
    {
      label: "verificação sem entrada",
      canUse: false,
      op: { type: "verify", finding: null, skeptics: 1 },
    },
    {
      label: "completude",
      canUse: true,
      op: { type: "completeness_check", task: "resuma", results: [] },
    },
    {
      label: "completude sem entrada",
      canUse: false,
      op: { type: "completeness_check", task: null, results: [] },
    },
  ];

  it.each(cases)("$label conserva apenas a política que pode usar", async ({ canUse, op }) => {
    const p = fixture(false, [{ ...op, id: "resumo" }]);
    p.confirm();
    const read = () => runWithLearnSession(origin, () => p.read());
    expect(await read()).toMatchObject({ status: "equivalent" });
    p.setPolicy("none");
    const before = p.database.serialize();
    const decision = canUse
      ? { status: "diverged", reason: "permissions", recheck: true }
      : { status: "equivalent", reason: null, recheck: false };
    p.unchanged(before);
    expect(await read()).toMatchObject({
      status: decision.status,
      reason: decision.reason,
      steps: [decision],
    });
    p.unchanged(before);
  });
});
