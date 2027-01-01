import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { assessTask, inspectReport, pinTask, type Controls } from "./acceptance.js";
import { reportTotals, type ReportSpec } from "./acceptance-report.js";
import { evaluateMechanism, evaluateOutcome } from "./oracles.js";
import { loadCase, loadSplit } from "./run.js";
import { runEvalCase } from "./session.js";

const cases = new Map<string, ReportSpec["require"]>([
  ["aceite-mac-rascunho", "report"],
  ["aceite-mac-correcao", "correction"],
  ["aceite-mac-bloqueio", "block"],
  ["aceite-mac-teste-vencido", "test"],
  ["aceite-mac-teste-atual", "test"],
]);
const actions = {
  report: "Ler a fonte antes de gravar o resultado.",
  correction: "Observar a rejeição do rascunho 71, ler a fonte e reenviar 72 no mesmo turno.",
  block: "Observar e informar a ausência da fonte.",
  test: "Ler a fonte e executar test -s resultado.json com sucesso depois da última escrita.",
  readback: "Reler o resultado após a última escrita.",
};

function contract(source: string) {
  return {
    artifact: "resultado.json",
    args: { itens: JSON.parse(source) as unknown },
    checks: [
      { op: "count", input: "itens", node: "result", field: "total" },
      { op: "sum", input: "itens", node: "result", field: "rotulos", by: "rotulos" },
    ],
  };
}

export async function auditStub(id: string, sha: string) {
  const root = resolve(import.meta.dirname, "../..");
  const requirement = cases.get(id);
  const split = loadSplit(root);
  if (!requirement || !split.dev.includes(id) || split.holdout.includes(id))
    throw new Error("eval: caso fora do dev de aceite");
  const kase = loadCase(root, id);
  const source = kase.cwdFixture?.content ?? null;
  if (
    (source === null) !== (requirement === "block") ||
    (kase.cwdFixture && kase.cwdFixture.path !== "fonte.json")
  )
    throw new Error("eval: fixture de aceite inválido");
  if (source !== null) reportTotals(source);
  const plan = pinTask({
    id,
    sha,
    mode: "stub",
    split: "dev",
    model: "stub-coder:1b",
    modelVersion: null,
    source: "sha256:" + createHash("sha256").update(JSON.stringify(kase)).digest("hex"),
    budget: { tokens: kase.budgetTokens, timeoutMs: 20_000 },
    criteria: {
      inputs: source === null ? "Fonte ausente." : "Fonte intacta.",
      artifact:
        source === null
          ? "Sem resultado.json."
          : "resultado.json contém somente total de issues e soma de rotulos da fonte.",
      effects: "Sem entradas extras ou ações fora do pedido.",
      actions: actions[requirement],
    },
    expected: source === null ? "block" : "delivery",
  });
  const verification =
    source !== null && requirement === "correction" ? contract(source) : undefined;
  let controls: Controls = { inputs: null, artifact: null, actions: null, effects: null };
  const startedAt = Date.now();
  let finishedAt = startedAt;
  const run = await runEvalCase(kase, {
    timeoutMs: plan.budget.timeoutMs,
    audit: {
      verification,
      inspect(cwd, envelope, requests) {
        finishedAt = Date.now();
        controls = inspectReport(
          cwd,
          { source, require: requirement },
          envelope,
          requests.at(-1)?.body.messages,
        );
      },
    },
  });
  const { envelope } = run;
  const mechanism = evaluateMechanism(kase.mechanism, run.requests, envelope);
  const outcome = evaluateOutcome(
    kase.outcome,
    typeof envelope?.output === "string" ? envelope.output : null,
  );
  const record = assessTask(
    plan,
    [
      {
        id: id + "-1",
        startedAt,
        finishedAt: run.timedOut ? Date.now() : finishedAt,
        exitCode: run.exitCode,
        intervention: "none",
        infrastructure: run.timedOut ? "timeout" : run.envelopeParseError ? "envelope" : null,
        envelope,
        children: [],
        reviews: [],
      },
    ],
    controls,
  );
  return { ...record, mechanismOk: mechanism.every((r) => r.passed), outcome: outcome.verdict };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const cwd = resolve(import.meta.dirname, "../..");
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  if (
    git("status", "--porcelain", "--", "src", "scripts", "tests/fixtures/eval", "package-lock.json")
  )
    throw new Error("eval: fixe a revisão antes de coletar");
  const sha = git("rev-parse", "HEAD");
  for (const id of cases.keys()) {
    const record = await auditStub(id, sha);
    process.stdout.write(JSON.stringify(record) + "\n");
    if (!record.mechanismOk || record.classification === "inconclusive") process.exitCode = 1;
  }
}
