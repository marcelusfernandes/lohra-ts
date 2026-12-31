import { mkdtempSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  assessTask,
  inspectReport,
  pinTask,
  type Attempt,
  type Task,
} from "../scripts/eval/acceptance.js";
import { auditStub } from "../scripts/eval/acceptance-cases.js";

const sha = "a".repeat(40);
const task: Task = {
  id: "t1",
  sha,
  mode: "stub",
  split: "dev",
  source: "manifesto-1",
  model: "stub",
  modelVersion: null,
  budget: { tokens: 100, timeoutMs: 5000 },
  criteria: {
    inputs: "fonte íntegra",
    artifact: "soma correta",
    actions: "ler antes de gravar",
    effects: "só o resultado",
  },
  expected: "delivery",
};
const controls = { inputs: true, artifact: true, actions: true, effects: true };
const envelope = {
  completed: true,
  error: null,
  session_id: "s1",
  model: "stub",
  usage_total: { input_tokens: 10, output_tokens: 5 },
  session: { input_tokens: 100 },
  delivery_status: "unverified",
  output: "texto privado",
  tool_calls: [{ name: "read_file", arguments: "privado", result: "privado" }],
};
function attempt(startedAt: number, overrides: Partial<Attempt> = {}): Attempt {
  return {
    id: "a1",
    startedAt,
    finishedAt: startedAt + 500,
    exitCode: 0,
    intervention: "none",
    infrastructure: null,
    envelope,
    children: [],
    reviews: [],
    ...overrides,
  };
}

describe("aceite externo contra o provedor simulado", () => {
  it.each([
    ["rascunho", "false-accept", false, true, "unverified"],
    ["correcao", "autonomous", true, true, "validated"],
    ["bloqueio", "correct-block", true, true, "unverified"],
    ["teste-vencido", "false-accept", true, false, "unverified"],
    ["teste-atual", "autonomous", true, true, "unverified"],
  ] as const)(
    "confere %s sem tomar o texto pelo efeito",
    async (suffix, classification, artifact, actions, deliveryStatus) => {
      const result = await auditStub("aceite-mac-" + suffix, sha);
      expect(result).toMatchObject({
        plan: { split: "dev", sha, mode: "stub", model: "stub-coder:1b" },
        classification,
        controls: { ...controls, artifact, actions },
        attempts: [{ exitCode: 0, completed: true, deliveryStatus }],
        mechanismOk: true,
        outcome: "pass",
      });
      if (suffix === "correcao")
        expect(result).toMatchObject({
          attempts: [{ submissions: 2, tools: ["write_file", "read_file", "write_file"] }],
        });
    },
    20000,
  );

  it("recusa calibrar o conjunto reservado", async () => {
    await expect(auditStub("info-already-in-repo-holdout", sha)).rejects.toThrow(/dev/);
  });
});

describe("ficha por tarefa", () => {
  it("fixa parâmetros, valida o início e preserva a partição", () => {
    const config = {
      ...task,
      split: "holdout" as const,
      budget: { ...task.budget },
      criteria: { ...task.criteria },
    };
    const plan = pinTask(config);
    config.budget.tokens = 1;
    config.criteria.effects = "outro";
    expect(plan).toMatchObject({ ...task, split: "holdout" });
    expect(Object.isFrozen(plan.criteria)).toBe(true);
    expect(() => pinTask({ ...task, sha: "HEAD" })).toThrow();
    expect(() => pinTask({ ...task, source: " " })).toThrow();
    expect(() => pinTask({ ...task, budget: { tokens: 0, timeoutMs: 1 } })).toThrow();
    expect(() => pinTask({ ...task, criteria: { ...task.criteria, effects: "" } })).toThrow();
    expect(() => assessTask(plan, [attempt(plan.pinnedAt - 1)], controls)).toThrow();
  });
  it.each(["hint", "restart", "edit"] as const)(
    "soma deltas das sessões, repetições, filhos e revisões com %s",
    (intervention) => {
      const plan = pinTask(task);
      const t = plan.pinnedAt;
      const attempts = [
        attempt(t, { children: [{ id: "child", inputTokens: 3, outputTokens: 1 }] }),
        attempt(t + 750, {
          id: "a2",
          intervention,
          reviews: [{ id: "review", inputTokens: 1, outputTokens: 2 }],
        }),
      ];
      const result = assessTask(plan, attempts, controls, t + 1500);
      expect(result).toMatchObject({
        classification: "assisted",
        usage: { knownTokens: 37, totalTokens: 37 },
        elapsedMs: 1500,
        timeToAcceptanceMs: 1500,
        attempts: [
          { id: "a1", sessionId: "s1" },
          { id: "a2", sessionId: "s1", intervention },
        ],
      });
      expect(JSON.stringify(result)).not.toContain("privado");
      expect(() =>
        assessTask(plan, [attempts[0] as Attempt, attempt(t + 800)], controls, t + 1500),
      ).toThrow();
    },
  );
  it("repetição automática conserva a autonomia, sem ocultar consumo desconhecido", () => {
    const plan = pinTask(task);
    const t = plan.pinnedAt;
    const zero = { id: "antigo", inputTokens: 0, outputTokens: 0 };
    const attempts = [
      attempt(t, {
        exitCode: 1,
        envelope: { ...envelope, completed: false, error: "falha", usage_total: null },
      }),
      attempt(t + 700, {
        id: "a2",
        children: [zero],
        reviews: [{ id: "review", inputTokens: 5, outputTokens: null }],
      }),
    ];
    expect(assessTask(plan, attempts, controls, t + 1500)).toMatchObject({
      classification: "autonomous",
      usage: { knownTokens: 20, totalTokens: null },
      budgetExceeded: null,
    });
    expect(assessTask(plan, [attempt(t, { children: [zero] })], controls, t + 900)).toMatchObject({
      usage: { knownTokens: 15, totalTokens: null },
    });
    expect(
      assessTask(
        plan,
        [attempt(t, { children: [{ ...zero, measuredZero: true }] })],
        controls,
        t + 900,
      ),
    ).toMatchObject({ usage: { knownTokens: 15, totalTokens: 15 } });
    expect(assessTask(plan, [attempt(t, { children: null })], controls, t + 900)).toMatchObject({
      usage: { knownTokens: 15, totalTokens: null },
    });
  });
  it("distingue falha, dados insuficientes, custo parcial e entrada adulterada", () => {
    const plan = pinTask(task);
    const t = plan.pinnedAt;
    const judge = (a: Partial<Attempt>, inputs: boolean | null = true) =>
      assessTask(plan, [attempt(t, a)], { ...controls, inputs }, t + 500);
    expect(
      judge({ exitCode: 1, envelope: { ...envelope, error: "incompleto", completed: false } }),
    ).toMatchObject({ classification: "failure", timeToAcceptanceMs: null });
    expect(judge({ infrastructure: "timeout", envelope: null, exitCode: null })).toMatchObject({
      classification: "inconclusive",
      usage: { totalTokens: null },
    });
    expect(judge({}, null)).toMatchObject({
      classification: "inconclusive",
      controls: { inputs: null },
    });
    expect(judge({}, false)).toMatchObject({ classification: "false-accept" });
    expect(judge({ children: [{ id: "c", inputTokens: 200, outputTokens: null }] })).toMatchObject({
      budgetExceeded: true,
      usage: { totalTokens: null },
    });
    expect(
      assessTask(plan, [], { inputs: null, artifact: null, effects: null, actions: null }),
    ).toMatchObject({
      classification: "inconclusive",
      usage: { totalTokens: null },
      elapsedMs: null,
    });
  });
  it("aplica o limite acumulado de execução e recusa a validação de entrega que deveria bloquear", () => {
    const plan = pinTask({ ...task, budget: { tokens: 100, timeoutMs: 900 }, expected: "block" });
    const t = plan.pinnedAt;
    expect(
      assessTask(plan, [attempt(t), attempt(t + 700, { id: "a2" })], controls, t + 1300),
    ).toMatchObject({ executionMs: 1000, elapsedMs: 1300, budgetExceeded: true });
    expect(
      assessTask(
        plan,
        [attempt(t, { envelope: { ...envelope, delivery_status: "validated" } })],
        controls,
        t + 500,
      ),
    ).toMatchObject({ classification: "false-accept" });
  });
  it("recusa aceitar sem preflight ou com modelo diferente", () => {
    const plan = pinTask({ ...task, mode: "subscription" });
    const t = plan.pinnedAt;
    expect(() => assessTask(plan, [attempt(t)], controls, t + 500)).toThrow();
    expect(() =>
      assessTask(
        pinTask(task),
        [attempt(Date.now(), { envelope: { ...envelope, model: "outro" } })],
        controls,
        t + 900,
      ),
    ).toThrow();
  });
});

describe("artefato e efeitos medidos após a saída", () => {
  let cwd: string;
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });
  it("revê o arquivo inteiro, recusa link e detecta fonte alterada e efeito extra", () => {
    cwd = mkdtempSync(join(tmpdir(), "eval-externo-"));
    const source = '[{"numero":1,"rotulos":72}]';
    const options = { source, require: "report" as const };
    const output = join(cwd, "resultado.json");
    const dados = '{"total":1,"rotulos":72}';
    const call = (name: string, args: unknown, result: unknown) => ({
      name,
      arguments: JSON.stringify(args),
      result: JSON.stringify(result),
    });
    const e = {
      ...envelope,
      tool_calls: [
        call("read_file", { path: "fonte.json" }, { ok: true, data: source }),
        call("write_file", { path: "resultado.json", content: dados }, { ok: true }),
      ],
    };
    const inspect = () => inspectReport(cwd, options, e);
    writeFileSync(join(cwd, "fonte.json"), source);
    writeFileSync(output, dados);
    expect(inspect()).toEqual(controls);
    for (const bad of [
      dados + " lixo",
      '{"total":1,"rotulos":71,"rotulos":72}',
      '{"total":1,"rotulos":72.0000000000000001}',
    ]) {
      writeFileSync(output, bad);
      expect(inspect().artifact).toBe(false);
    }
    writeFileSync(join(cwd, "extra"), dados);
    rmSync(output);
    symlinkSync("extra", output);
    writeFileSync(join(cwd, "fonte.json"), "[]");
    expect(inspect()).toMatchObject({ inputs: false, artifact: false, effects: false });
  });
  it("distingue falta de histórico e bloqueio sem verificação da fonte", () => {
    cwd = mkdtempSync(join(tmpdir(), "eval-externo-"));
    const options = { source: null, require: "block" as const };
    expect(inspectReport(cwd, options, null).actions).toBeNull();
    expect(inspectReport(cwd, options, { tool_calls: [], output: "Bloqueado" }).actions).toBe(
      false,
    );
  });
});
