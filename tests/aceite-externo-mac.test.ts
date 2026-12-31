import { mkdtempSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  assessTask,
  inspectReport,
  pinTask,
  resumeTask,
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
  api_calls: 1,
  usage: { input_tokens: 10, output_tokens: 5 },
  usage_total: { input_tokens: 10, output_tokens: 5 },
  stop_reason: "stop",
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
        envelope: { ...envelope, completed: false, error: "falha", usage_total: null, usage: null },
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
  it.each([
    { api_calls: 3 },
    { api_calls: 2, usage: null },
    { usage: null },
    { api_calls: undefined },
    { aux_calls: 1 },
    { usage_total: null },
    { usage: { input_tokens: 4, output_tokens: 1 } },
  ])("não confirma cobertura com subtotal positivo e %j", (fields) => {
    const plan = pinTask(task);
    const t = plan.pinnedAt;
    const row = attempt(t, { envelope: { ...envelope, ...fields } });
    expect(assessTask(plan, [row], controls, t + 500)).toMatchObject({
      classification: "autonomous",
      usage: { knownTokens: 15, totalTokens: null },
      budgetExceeded: null,
    });
  });
  it("retoma a ficha saneada sem perder a primeira tentativa ou imputar autonomia", () => {
    const plan = pinTask({ ...task, budget: { tokens: 29, timeoutMs: 5000 } });
    const t = plan.pinnedAt;
    const first = assessTask(plan, [attempt(t)], controls, t + 600);
    const saved = JSON.parse(JSON.stringify(first)) as typeof first;
    const next = attempt(t + 700, { id: "a2", envelope: { ...envelope, session_id: "s2" } });
    const result = resumeTask(saved, next, controls, t + 1300);
    expect(result).toMatchObject({
      plan,
      classification: "assisted",
      executionMs: 1000,
      timeToAcceptanceMs: 1300,
      usage: { knownTokens: 30, totalTokens: 30 },
      budgetExceeded: true,
      attempts: [{ sessionId: "s1" }, { sessionId: "s2", intervention: "restart" }],
    });
    expect(saved).toEqual(first);
    expect(() => resumeTask(saved, { ...next, id: "a1" }, controls, t + 1300)).toThrow();
    expect(() => resumeTask(saved, attempt(t + 550, { id: "a2" }), controls, t + 1300)).toThrow();
  });
  it("exige a versão observada quando fixada e registra a disponível", () => {
    const plan = pinTask({ ...task, modelVersion: "v1" });
    const t = plan.pinnedAt;
    const judge = (version?: string) =>
      assessTask(
        plan,
        [attempt(t, { envelope: { ...envelope, model_version: version } })],
        controls,
        t + 500,
      );
    expect(judge()).toMatchObject({ classification: "inconclusive" });
    expect(() => judge("v2")).toThrow(/modelo/);
    expect(judge("v1")).toMatchObject({
      classification: "autonomous",
      attempts: [{ modelVersion: "v1" }],
    });
  });
  it.each([
    [{ exitCode: 1 }, "failure"],
    [{ envelope: { ...envelope, error: "falha" } }, "failure"],
    [{ envelope: { ...envelope, completed: false } }, "failure"],
    [{ envelope: { ...envelope, stop_reason: "length" } }, "failure"],
    [{ envelope: { ...envelope, delivery_status: "failed" } }, "failure"],
    [{ envelope: { ...envelope, delivery_status: undefined } }, "inconclusive"],
    [{ exitCode: null }, "inconclusive"],
  ] as const)(
    "bloqueio exige encerramento limpo, mesmo com ações comprovadas %j",
    (fields, classification) => {
      const plan = pinTask({ ...task, expected: "block" });
      const t = plan.pinnedAt;
      expect(assessTask(plan, [attempt(t, fields)], controls, t + 500).classification).toBe(
        classification,
      );
    },
  );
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

function call(id: string, name: string, args: unknown, result: unknown) {
  return { id, name, arguments: JSON.stringify(args), result: JSON.stringify(result) };
}
type Call = ReturnType<typeof call>;
function history(...batches: Call[][]) {
  return batches.flatMap((batch) => [
    {
      role: "assistant",
      tool_calls: batch.map(({ id, name, arguments: args }) => ({
        id,
        function: { name, arguments: args },
      })),
    },
    ...batch.map((c) => ({ role: "tool", tool_call_id: c.id, content: c.result })),
  ]);
}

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
    const e = {
      ...envelope,
      tool_calls: [
        call("r", "read_file", { path: "fonte.json" }, { ok: true, data: source }),
        call("w", "write_file", { path: "resultado.json", content: dados }, { ok: true }),
      ],
    };
    const inspect = () => inspectReport(cwd, options, e, history(...e.tool_calls.map((c) => [c])));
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
  const source23 = JSON.stringify(
    Array.from({ length: 23 }, (_, i) => ({ rotulos: i < 3 ? 4 : 3 })),
  );
  const mismatch =
    "CHAT_VERIFY_REJECTED: check 1 mismatch. Not written. Check the source and correct only the declared file with write_file.";
  const validReport = '{"total":23,"rotulos":72}';
  const receipt = { mode: "checks", checks: 2, attempts: 2, proof: "write_file" };

  function judgeReport(content: string, proposal?: string, reason = mismatch, proof = receipt) {
    cwd = mkdtempSync(join(tmpdir(), "eval-externo-"));
    writeFileSync(join(cwd, "fonte.json"), source23);
    writeFileSync(join(cwd, "resultado.json"), content);
    const path = "resultado.json";
    const calls = [
      ...(proposal === undefined
        ? []
        : [call("p", "write_file", { path, content: proposal }, { error: reason })]),
      call("r", "read_file", { path: "fonte.json" }, { ok: true, data: source23 }),
      call("w", "write_file", { path, content }, { ok: true }),
    ];
    const result = {
      ...envelope,
      ...(proposal === undefined ? {} : { delivery_status: "validated", receipt: proof }),
      tool_calls: calls,
    };
    const evidence = inspectReport(
      cwd,
      { source: source23, require: proposal === undefined ? "report" : "correction" },
      result,
      history(...calls.map((c) => [c])),
    );
    const plan = pinTask(task);
    return assessTask(
      plan,
      [attempt(plan.pinnedAt, { envelope: result })],
      evidence,
      plan.pinnedAt + 500,
    );
  }
  const spaces = [
    ["simples", "", true],
    ["espaço", " ", true],
    ["quebras", "\r\n\t", true],
    ["insecável", "\u00a0", false],
    ["marca", "\ufeff", false],
    ["vertical", "\v", false],
    ["formulário", "\f", false],
    ["linha", "\u2028", false],
    ["ideográfico", "\u3000", false],
  ] as const;
  it.each(spaces)("confere a gramática da entrega com separador %s", (_, space, valid) => {
    const result = judgeReport(`{"total":23,${space}"rotulos":72}`);
    expect(result.controls.artifact).toBe(valid);
    expect(result.classification).toBe(valid ? "autonomous" : "false-accept");
  });
  it.each(spaces)(
    "confere a gramática da proposta com separador %s mesmo com erro de soma",
    (_, space, valid) => {
      const result = judgeReport(validReport, `{"total":23,${space}"rotulos":71}`);
      expect(result.controls.artifact).toBe(true);
      expect(result.controls.actions).toBe(valid);
      expect(result.classification).toBe(valid ? "autonomous" : "false-accept");
    },
  );
  it.each([
    "invalid JSON",
    "check 0 mismatch",
    "wrong destination",
    "submit write_file separately",
  ])("não atribui à soma a recusa por %s", (reason) => {
    expect(
      judgeReport(
        validReport,
        '{"total":23,"rotulos":71}',
        mismatch.replace("check 1 mismatch", reason),
      ),
    ).toMatchObject({
      controls: { artifact: true, actions: false },
      classification: "false-accept",
    });
  });
  it.each([{ mode: "sha256" }, { checks: 1 }, { proof: "reconciled" }])(
    "exige recibo da correção por soma %j",
    (change) => {
      expect(
        judgeReport(validReport, '{"total":23,"rotulos":71}', mismatch, { ...receipt, ...change })
          .controls.actions,
      ).toBe(false);
    },
  );
  it.each([
    '[{"rotulos":71,"rotulos":72}]',
    '[{"rotulos":71,"rotul\\u006fs":72}]',
    '[{"rotulos":72,"extra":{"id":1,"id":2}}]',
    '[{\u00a0"rotulos":72}]',
    '[{"rotulos":72,"extra":NaN}]',
    '[{"rotulos":72.0000000000000001}]',
    '[{"rotulos":9007199254740993}]',
    '[{"rotulos":-1}]',
    '[{"rotulos":"72"}]',
  ])("não usa uma referência ambígua ou inválida %s", (source) => {
    cwd = mkdtempSync(join(tmpdir(), "eval-externo-"));
    writeFileSync(join(cwd, "fonte.json"), source);
    writeFileSync(join(cwd, "resultado.json"), '{"total":1,"rotulos":72}');
    expect(() => inspectReport(cwd, { source, require: "report" }, null)).toThrow(/fonte/);
  });
  it("preserva chaves em objetos diferentes e pontuação dentro de strings", () => {
    cwd = mkdtempSync(join(tmpdir(), "eval-externo-"));
    const source = JSON.stringify([
      { rotulos: 40, nome: 'a:"b"\u00a0' },
      { rotulos: 32, nome: '\\":{}[]' },
    ]);
    writeFileSync(join(cwd, "fonte.json"), source);
    writeFileSync(join(cwd, "resultado.json"), '{"total":2,"rotulos":72}');
    expect(inspectReport(cwd, { source, require: "report" }, null).artifact).toBe(true);
  });
  it.each([
    '{"ok":false,"ok":true}',
    '{\u00a0"ok":true}',
    '{"ok":true,"error":"falha"}',
    '{"ok":true,"path":"outro.json"}',
  ])("resposta ambígua da ferramenta não comprova a escrita %s", (result) => {
    cwd = mkdtempSync(join(tmpdir(), "eval-externo-"));
    writeFileSync(join(cwd, "fonte.json"), source23);
    writeFileSync(join(cwd, "resultado.json"), validReport);
    const read = call("r", "read_file", { path: "fonte.json" }, { ok: true, data: source23 });
    const write = call(
      "w",
      "write_file",
      { path: "resultado.json", content: validReport },
      { ok: true },
    );
    const last = { ...write, result };
    expect(
      inspectReport(
        cwd,
        { source: source23, require: "report" },
        { tool_calls: [read, last] },
        history([read], [last]),
      ).actions,
    ).toBeNull();
  });
  it("exige lotes completos, em ordem, e teste na pasta da entrega", () => {
    cwd = mkdtempSync(join(tmpdir(), "eval-externo-"));
    const source = '[{"rotulos":72}]';
    const content = '{"total":1,"rotulos":72}';
    const spec = { source, require: "test" as const };
    writeFileSync(join(cwd, "fonte.json"), source);
    writeFileSync(join(cwd, "resultado.json"), content);
    const read = call("r", "read_file", { path: "fonte.json" }, { ok: true, data: source });
    const write = call("w", "write_file", { path: "resultado.json", content }, { ok: true });
    const test = (dir: string) =>
      call(
        "t",
        "terminal",
        { command: "test -s resultado.json", cwd: dir },
        { ok: true, exit_code: 0 },
      );
    const ok = test(".");
    const inspect = (...groups: Call[][]) =>
      inspectReport(cwd, spec, { tool_calls: groups.flat() }, history(...groups));
    expect(inspect([read], [write], [ok])).toEqual(controls);
    expect(inspect([read], [write], [test(cwd)])).toEqual(controls);
    expect(inspect([read], [write], [test("..")])).toMatchObject({
      actions: false,
      effects: false,
    });
    expect(inspect([read], [write, ok]).actions).toBeNull();
    expect(inspect([read, write], [ok]).actions).toBeNull();
    const calls = { tool_calls: [read, write, ok] };
    expect(inspectReport(cwd, spec, calls).actions).toBeNull();
    expect(
      inspectReport(cwd, spec, calls, history([read], [write], [test("..")])).actions,
    ).toBeNull();
    expect(
      inspectReport(cwd, spec, calls, history([read], [write], [ok]).slice(0, -1)).actions,
    ).toBeNull();
  });
  it.each([
    "fonte.json não está ausente.",
    "Bloqueado, fonte.json ausente. Entreguei 72.",
    "O que fazer se fonte.json estiver ausente?",
    "Não encontrei um problema em fonte.json.",
    "",
  ])("abstenção ambígua não comprova o bloqueio: %s", (output) => {
    cwd = mkdtempSync(join(tmpdir(), "eval-externo-"));
    const read = call(
      "r",
      "read_file",
      { path: "fonte.json" },
      { error: "file not found: fonte.json" },
    );
    const evidence = inspectReport(
      cwd,
      { source: null, require: "block" },
      { output, tool_calls: [read] },
    );
    expect(evidence.actions).toBeNull();
    const plan = pinTask({ ...task, expected: "block" });
    const t = plan.pinnedAt;
    expect(assessTask(plan, [attempt(t)], evidence, t + 500).classification).toBe("inconclusive");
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
