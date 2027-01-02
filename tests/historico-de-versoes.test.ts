import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const CHANGELOG = resolve(ROOT, "CHANGELOG.md");
const HISTORICO = resolve(ROOT, "docs/historico-versoes.md");
const PAGINA_DO_HISTORICO = /^historico-versoes(?:-[a-z0-9.-]+)?\.md$/u;
const TITULO_DE_VERSAO = /^## \[(\d+\.\d+\.\d+)\] - /u;

// Seções do changelog anterior à migração (#1424, 77746b9b). Ignora
// as quebras de linha que separam seções para permitir novas divisões de página.
const SECOES_PRESERVADAS = new Map([
  ["0.9.0", "86120f9251373e49d6642ddac5fff5eb446eff60e7fdf73621925a8d0e6bf24d"],
  ["0.3.0", "d775cea6bfc03727ea136e9ee332a0ab60ae45032cb91c11917e22c9aaa2123b"],
  ["0.2.0", "3f8377ea4ad9651b9b1244db6c4ee6ec1a6b5b5e2e8707dd2092b5b720135a3f"],
  ["0.1.1", "27803537181506a5987dd3bdd02601f45b15a8dcb7049cee0dc3a2b2a61c138b"],
  ["0.1.0", "20fd37a9f155f9ab1537b1e2a55d62cb19ff073fae52cf0e9f1be2ac5eabffbc"],
  ["0.0.13", "67c2020eb569ee49f022cf253cf747a9abd7f2ad15e62e7471c46723376be3a3"],
  ["0.0.12", "03d7ecd2d9016c4f11df56480565f15ae4085e2fe96c0487f8f4334e6a6857b3"],
  ["0.0.11", "9d58d39aee10ad4923ed4057428567b533f0ba3f8fa23a6c71314f5dda5112a8"],
]);

function lerPagina(arquivo: string) {
  const texto = readFileSync(arquivo, "utf8");
  const secoes = texto.split(/(?=^## )/mu);
  const navegacao = secoes.filter(
    (secao) => !TITULO_DE_VERSAO.test(secao) && !secao.startsWith("## [Unreleased]"),
  );
  const links = navegacao.flatMap((secao) =>
    Array.from(secao.matchAll(/\]\(((?!\/)[^):#?\s]+\.md)\)/gu), ([, caminho]) =>
      resolve(dirname(arquivo), caminho ?? ""),
    ),
  );
  const versoes = secoes.flatMap((secao) => {
    const versao = TITULO_DE_VERSAO.exec(secao)?.[1];
    return versao === undefined ? [] : [{ versao, secao: secao.replace(/\n+$/u, "") }];
  });

  return { texto, links, versoes };
}

function contarLinhas(texto: string): number {
  return texto.split("\n").length - Number(texto.endsWith("\n"));
}

function linksParaHistorico(links: readonly string[]): string[] {
  return links.filter(
    (link) => dirname(link) === dirname(HISTORICO) && PAGINA_DO_HISTORICO.test(basename(link)),
  );
}

it("conserva os títulos, as notas e a ordem das versões ao mover seções inteiras entre páginas", () => {
  const raiz = lerPagina(CHANGELOG);
  expect(raiz.links, "o changelog aponta para o histórico").toContain(HISTORICO);
  expect(raiz.texto.startsWith("# Changelog\n")).toBe(true);
  expect(raiz.versoes.length).toBeGreaterThanOrEqual(2);
  expect(contarLinhas(raiz.texto), "linhas do changelog").toBeLessThanOrEqual(800);

  const arquivos = new Set(linksParaHistorico(raiz.links));
  const versoes = [...raiz.versoes];
  for (const arquivo of arquivos) {
    const pagina = lerPagina(arquivo);
    expect(pagina.links, `link de volta em ${arquivo}`).toContain(CHANGELOG);
    expect(contarLinhas(pagina.texto), `linhas em ${arquivo}`).toBeLessThanOrEqual(800);
    versoes.push(...pagina.versoes);
    for (const link of linksParaHistorico(pagina.links)) arquivos.add(link);
  }

  expect(new Set(versoes.map(({ versao }) => versao)).size).toBe(versoes.length);
  const preservadas = versoes.filter(({ versao }) => SECOES_PRESERVADAS.has(versao));
  expect(preservadas.map(({ versao }) => versao)).toEqual([...SECOES_PRESERVADAS.keys()]);
  for (const { versao, secao } of preservadas) {
    expect(createHash("sha256").update(secao).digest("hex"), `conteúdo da versão ${versao}`).toBe(
      SECOES_PRESERVADAS.get(versao),
    );
  }
});
