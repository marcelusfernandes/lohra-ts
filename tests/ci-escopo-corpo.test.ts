import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

// Editar o corpo da PR reavalia só o `escopo` (#1205). O `ci.yml` não escuta
// `edited`: a edição rodava o CI inteiro de novo e cancelava o run do código
// (20% dos job-min medidos entre 06/12 e 31/12).
const ler = (rel: string): string => {
  const caminho = fileURLToPath(new URL(`../${rel}`, import.meta.url));
  return existsSync(caminho) ? readFileSync(caminho, "utf8") : "";
};
const ci = ler(".github/workflows/ci.yml");
const corpo = ler(".github/workflows/escopo-corpo.yml");

/** Bloco de um job de primeiro nível; vazio quando o job não existe, para a
 * falha ser de asserção (controle negativo), nunca de coleta. */
function jobBlock(yaml: string, job: string): string {
  const lines = yaml.split(/\r?\n/u);
  const start = lines.findIndex((line) => line === `  ${job}:`);
  if (start < 0) return "";
  const end = lines.findIndex((line, index) => index > start && /^ {2}\S/u.test(line));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

function triggerBlock(yaml: string): string {
  const lines = yaml.split(/\r?\n/u);
  const start = lines.findIndex((line) => /^on:/u.test(line));
  if (start < 0) return "";
  const end = lines.findIndex((line, index) => index > start && /^\S/u.test(line));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

it("o ci.yml não roda em edição do corpo da PR", () => {
  const gatilho = triggerBlock(ci);
  expect(gatilho).toMatch(/types: \[opened, synchronize, reopened\]$/mu);
  // comentários podem citar a palavra; o que não pode é o tipo na lista
  expect(gatilho).not.toMatch(/^\s*types: \[[^\]]*edited/mu);
});

it("o escopo-corpo.yml dispara só em pull_request do tipo edited", () => {
  expect(triggerBlock(corpo)).toMatch(/^on:\n {2}pull_request:\n {4}types: \[edited\]$/mu);
});

it("roda só o job escopo, com o mesmo comando, permissões e nome de check do ci.yml", () => {
  const jobs = corpo.slice(Math.max(0, corpo.search(/^jobs:$/mu)));
  expect(jobs).toMatch(/^jobs:$/mu);
  expect([...jobs.matchAll(/^ {2}([\w-]+):$/gmu)].map((m) => m[1])).toEqual(["escopo"]);
  const novo = jobBlock(corpo, "escopo");
  const original = jobBlock(ci, "escopo");
  expect(novo).not.toBe("");
  expect(novo).not.toMatch(/^ {4}name:/mu);
  for (const trecho of [
    "runs-on: ubuntu-latest",
    "contents: read",
    "issues: read",
    "fetch-depth: 0",
    "run: npm ci",
    "GH_TOKEN: ${{ github.token }}",
    "run: npm run ci:escopo",
  ]) {
    expect(novo, trecho).toContain(trecho);
    expect(original, trecho).toContain(trecho);
  }
});

it("tem grupo de concorrência próprio, separado do ci", () => {
  const grupo = corpo.match(/^ {2}group: (.+)$/mu)?.[1] ?? "";
  expect(grupo).toBe("escopo-corpo-${{ github.ref }}");
  expect(ci).not.toContain("group: escopo-corpo-");
});
