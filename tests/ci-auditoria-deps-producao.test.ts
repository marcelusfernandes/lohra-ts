// #1063: verifica o contrato offline. O estado dos avisos no registry muda
// independentemente do repositório e não faz parte desta suíte.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const linhas = ci.split(/\r?\n/u);
const inicio = linhas.indexOf("  audit-production:");
const fim = linhas.findIndex((linha, i) => i > inicio && /^ {2}\S/u.test(linha));
// Job ausente na base deve falhar por asserção, sem erro de coleta.
const job = inicio < 0 ? [] : linhas.slice(inicio + 1, fim < 0 ? undefined : fim);
const bloco = job.join("\n");

describe("ci.yml — audit-production (#1063)", () => {
  it("roda em PR e push na main, sem depender de outro job ou tolerar falhas", () => {
    expect(ci).toMatch(/^ {2}push:\r?\n {4}branches: \[main\]$/mu);
    expect(ci).toMatch(/^ {2}pull_request:$/mu);
    expect(job).toContain("    runs-on: ubuntu-latest");
    expect(bloco).toMatch(/^ {4}timeout-minutes: [1-5]$/mu);
    expect(bloco).not.toMatch(/^ +(?:- )?(?:if|needs|continue-on-error):/mu);
  });

  it("limita as permissões à leitura do conteúdo e dispensa segredos", () => {
    expect(bloco).toMatch(/^ {4}permissions:\n {6}contents: read\n {4}\S/mu);
    expect(bloco).not.toContain("secrets");
  });

  it("usa Node 22 e executa somente a auditoria do lock de produção, sem mascarar a saída", () => {
    expect(job).toContain("    steps:");
    expect(job.slice(job.indexOf("    steps:") + 1).filter(Boolean)).toEqual([
      "      - uses: actions/checkout@v4",
      "        with:",
      "          persist-credentials: false",
      "      - uses: actions/setup-node@v4",
      "        with:",
      '          node-version: "22"',
      "      - run: npm audit --package-lock-only --omit=dev --audit-level=high --ignore-scripts",
    ]);
  });
});
