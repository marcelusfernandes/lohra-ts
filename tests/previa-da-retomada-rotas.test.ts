import { describe, expect, it, vi } from "vitest";

import { WorkflowEngine } from "../src/workflow/engine.js";
import { compareResumeIdentities } from "../src/workflow/resume-comparison.js";
import { buildWorkflowIdentity } from "../src/workflow/resume-diagnostic.js";
import type { ChildRuntime } from "../src/workflow/runtime.js";
import { validateSpec } from "../src/workflow/schema.js";
import { isValidationError } from "../src/workflow/types.js";

const body = { prompt: "texto" };
const loop = { type: "loop_until_dry", body, max_rounds: 1, stop_after_k_empty: 1 };
const pipe = { type: "pipeline", items: ["a"] };
const panel = { type: "judge_panel", attempts: ["a"], synthesize: null };
const invalidCount = { toString: null };
const blocked = { prompt: null };
const fixed = { ...body, model: "fixo" };
const reference = "${args.valor}";
const tiers = (model: string) => ({ execution: "small" as const, small: { model } });

function plan(operation: Record<string, unknown>) {
  const nodes = [
    { id: "origem", ...operation },
    { id: "leitura", type: "checkpoint", prompt: "rever", depends_on: ["origem"] },
  ];
  const raw = { meta: { name: "alcance" }, nodes };
  const spec = validateSpec(raw);
  if (isValidationError(spec)) throw new Error(spec.message);
  const runId = "plano";
  const authorizationJson = JSON.stringify({
    runId,
    steps: nodes.map(({ id }) => ({
      stepId: id,
      childId: "filho-" + id,
      attempt: 0,
      obligation: "relato",
      destination: null,
      permissions: [],
    })),
  });
  const row = { run_id: runId, spec_json: JSON.stringify(raw), args_json: "{}", tainted: 0 };
  const build = (model: string) =>
    buildWorkflowIdentity({ row, tiers: tiers(model), authorizationJson });
  return { spec, build };
}

describe("rotas alcançáveis antes de uma parada estática #1311", () => {
  it.each([
    [{ type: "agent", prompt: null }, []],
    [{ type: "verify", finding: null, skeptics: 1 }, []],
    [{ type: "verify", finding: "a", skeptics: "x" }, []],
    [{ ...panel, judges: 1 }, ["novo", "novo"]],
    [{ ...panel, judges: "x" }, ["novo"]],
    [{ ...panel, judges: { valueOf: null } }, ["novo"]],
    [{ ...panel, attempts: null, judges: invalidCount }, []],
    [{ ...panel, attempts: "texto", judges: invalidCount }, []],
    [{ ...panel, attempts: [], judges: "x" }, []],
    [{ type: "completeness_check", task: null, results: "a" }, []],
    [{ type: "completeness_check", task: "a", results: null }, []],
    [{ ...loop, body: null }, []],
    [{ ...loop, body: "${args.items}" }, []],
    [{ ...loop, body: blocked }, []],
    [{ ...loop, max_rounds: "x" }, []],
    [{ ...loop, stop_after_k_empty: "x" }, []],
    [{ ...pipe, stages: [blocked, body] }, []],
    [{ ...pipe, stages: [blocked, fixed] }, []],
    [{ ...pipe, stages: [fixed, blocked, body] }, ["fixo"]],
    [{ ...pipe, stages: [body, blocked] }, ["novo"]],
    [{ ...pipe, stages: [fixed, body] }, ["fixo", "novo"]],
    [{ ...pipe, stages: [{}] }, ["novo"]],
    [{ type: "agent", prompt: false }, ["novo"]],
    [{ type: "verify", finding: 0, skeptics: 0 }, ["novo"]],
    [{ type: "verify", finding: "a", skeptics: "-2" }, ["novo"]],
    [{ type: "completeness_check", task: 0, results: false }, ["novo"]],
    [{ ...loop, body: {} }, ["novo"]],
    [{ ...loop, max_rounds: 0, stop_after_k_empty: 0 }, ["novo"]],
  ] as const)("confronta o diagnóstico com as chamadas de %j", async (operation, expected) => {
    const { spec, build } = plan(operation);
    const models: unknown[] = [];
    const runtime: ChildRuntime = {
      spawn(request) {
        models.push(request.model);
        return String(models.length);
      },
      collect: () => ({ status: "complete", output: "ok" }),
      steer: vi.fn(),
      cancel: vi.fn(),
    };
    const engine = new WorkflowEngine({ runtime, tiers: tiers("novo") });
    expect((await engine.run(spec)).engineFaults).toBe(0);
    expect(models).toEqual(expected);

    const before = build("antigo");
    const after = build("novo");
    if (!before.ok || !after.ok) throw new Error("identidade inválida");
    expect(after.identity.steps[0]?.route === null).toBe(models.length === 0);
    const decision = compareResumeIdentities(before.identity, after.identity);
    const changed = models.includes("novo");
    expect(decision.status).toBe(changed ? "diverged" : "equivalent");
    expect(decision.affected).toEqual(changed ? after.identity.steps.map((s) => s.stepId) : []);
  });

  it.each([
    { type: "agent", prompt: reference },
    { ...panel, attempts: reference, judges: "x" },
    { ...panel, judges: reference },
    { type: "verify", finding: reference, skeptics: 1 },
    { type: "completeness_check", task: reference, results: "a" },
    { type: "completeness_check", task: "a", results: reference },
    { ...loop, body: { prompt: reference } },
    { ...pipe, stages: [{ prompt: reference }, body] },
  ])("preserva rotas possíveis quando %j depende da resolução", (operation) => {
    const { build } = plan(operation);
    const before = build("antigo");
    const after = build("novo");
    if (!before.ok || !after.ok) throw new Error("identidade inválida");
    expect(compareResumeIdentities(before.identity, after.identity)).toMatchObject({
      status: "diverged",
      affected: after.identity.steps.map((s) => s.stepId),
    });
  });

  it.each([
    { ...panel, judges: invalidCount },
    { ...panel, judges: [invalidCount] },
    { ...panel, attempts: [], judges: invalidCount },
  ])("detecta a exceção de %j antes da primeira chamada", async (operation) => {
    const { spec, build } = plan(operation);
    const runtime = { spawn: vi.fn(), collect: vi.fn(), steer: vi.fn(), cancel: vi.fn() };
    const engine = new WorkflowEngine({ runtime, tiers: tiers("novo") });
    expect((await engine.run(spec)).engineFaults).toBe(1);
    expect(runtime.spawn).not.toHaveBeenCalled();
    for (const model of ["antigo", "novo"])
      expect(build(model)).toMatchObject({ ok: false, reason: "invalid_decision" });
  });

  it("limita o diagnóstico quando o número de rodadas não admite conversão", () => {
    expect(plan({ ...loop, max_rounds: { toString: null } }).build("novo")).toMatchObject({
      ok: false,
      reason: "invalid_decision",
    });
  });
});
