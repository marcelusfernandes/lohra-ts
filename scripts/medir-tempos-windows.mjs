// Instrumentação provisória da #1151. Retirar junto com scripts.pretest após A/B.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import process from "node:process";

const arquivos = [
  "tests/chat-resume-notice.test.ts",
  "tests/cron-store-cross-process.test.ts",
  "tests/state-migrations.test.ts",
];

function resumo(stdout) {
  const { testResults } = JSON.parse(stdout);
  assert.equal(testResults.length, arquivos.length);
  return arquivos.map((nome, i) => {
    const arquivo = testResults.find((t) => t.name.replaceAll("\\", "/").endsWith("/" + nome));
    const ms = Math.round(arquivo.endTime - arquivo.startTime);
    assert.ok(Number.isFinite(ms) && ms >= 0);
    const casos = arquivo.assertionResults.map(({ status, duration }, j) => {
      assert.ok(status === "passed" || status === "failed");
      assert.ok(Number.isFinite(duration) && duration >= 0);
      return { id: j + 1, status, ms: Math.round(duration) };
    });
    assert.equal(casos.length, [2, 7, 17][i]);
    return { nome, ms, casos };
  });
}

function medir(executar, registrar) {
  for (let rodada = 1; rodada <= 3; rodada++) {
    const inicio = performance.now();
    let codigo = null;
    let etapa = "execucao";
    let resultado;
    try {
      const filho = executar();
      codigo = filho.status;
      if (filho.error || codigo === null) throw new Error("Vitest indisponível");
      etapa = "relatorio";
      const relatorio = resumo(filho.stdout);
      const casos = relatorio.flatMap((a) => a.casos);
      const falhas = casos.filter((c) => c.status === "failed").length;
      resultado = {
        resultado: codigo === 0 && falhas === 0 ? "PASS" : "FAIL",
        total: casos.length,
        falhas,
        arquivos: relatorio,
      };
    } catch (erro) {
      // Uma falha da medição não impede as rodadas seguintes nem a suíte oficial.
      resultado = { resultado: "ERRO_COLETA", etapa, tipo: erro.name };
    }
    registrar({ rodada, codigo, ms: Math.round(performance.now() - inicio), ...resultado });
  }
}

const env = process.env;
if (
  process.platform === "win32" &&
  env.GITHUB_ACTIONS === "true" &&
  env.GITHUB_EVENT_NAME === "pull_request" &&
  env.GITHUB_JOB === "windows-checks" &&
  env.GITHUB_HEAD_REF === "test/1151-tempos-windows"
) {
  const registrar = (linha) => process.stdout.write("TEMPOS_1151 " + JSON.stringify(linha) + "\n");
  try {
    const pr = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")).pull_request;
    const shas = { base: pr.base.sha, candidato: env.CANDIDATE_SHA, execucao: env.EXECUTION_SHA };
    assert.equal(pr.head.sha, shas.candidato);
    assert.ok(Object.values(shas).every((s) => /^[0-9a-f]{40}$/.test(s)));
    medir(
      () =>
        spawnSync(
          process.execPath,
          [
            "node_modules/vitest/vitest.mjs",
            "run",
            ...arquivos,
            "--no-file-parallelism",
            "--reporter=json",
          ],
          { encoding: "utf8", windowsHide: true },
        ),
      (linha) => registrar({ ...shas, ...linha }),
    );
  } catch (erro) {
    registrar({ resultado: "ERRO_COLETA", etapa: "metadados", tipo: erro.name });
  }
}

if (process.env.NODE_TEST_CONTEXT) {
  const { test } = await import("node:test");
  test("isola três rodadas, informa falha e erro de coleta sem expor conteúdo", () => {
    const linhas = [];
    const sucesso = {
      status: 0,
      stdout: JSON.stringify({
        testResults: arquivos.map((name, i) => ({
          name: "D:\\fonte\\" + name.replaceAll("/", "\\"),
          startTime: 100,
          endTime: 145,
          assertionResults: Array.from({ length: [2, 7, 17][i] }, () => ({
            title: "privado",
            status: "passed",
            duration: 3,
          })),
        })),
      }),
    };
    const falha = JSON.parse(sucesso.stdout);
    falha.testResults[0].assertionResults[1].status = "failed";
    const execucoes = [
      sucesso,
      { status: 1, stdout: JSON.stringify(falha) },
      { status: 1, stdout: "privado" },
    ];
    medir(
      () => execucoes.shift(),
      (linha) => linhas.push(linha),
    );
    assert.deepEqual(
      linhas.map((l) => l.resultado),
      ["PASS", "FAIL", "ERRO_COLETA"],
    );
    assert.deepEqual(
      linhas.map((l) => l.codigo),
      [0, 1, 1],
    );
    assert.equal(linhas[0].total, 26);
    assert.equal(linhas[0].arquivos[0].ms, 45);
    assert.equal(linhas[1].arquivos[0].casos[1].ms, 3);
    assert.equal(linhas[1].arquivos[0].casos[1].status, "failed");
    assert.doesNotMatch(JSON.stringify(linhas), /privado|fonte/);
  });
}
