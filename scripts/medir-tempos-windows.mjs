// Instrumentação provisória da #1151. Retirar junto com scripts.pretest após A/B.
import assert from "node:assert/strict";
import process from "node:process";

const arquivos = [
  "tests/chat-resume-notice.test.ts",
  "tests/cron-store-cross-process.test.ts",
  "tests/state-migrations.test.ts",
];

function medir() {
  throw new Error("medição ainda não implementada");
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
