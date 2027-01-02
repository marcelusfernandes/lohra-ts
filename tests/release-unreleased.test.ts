// `[Unreleased]` no corte de versão (issue #1227): os itens escritos à mão
// entram na seção da versão nova; o que o script não sabe interpretar recusa
// antes de qualquer escrita.
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { check } from "prettier";
import { afterEach, describe, expect, it } from "vitest";

import { insertChangelogSection, runRelease } from "../scripts/release.js";
import {
  commitTudo,
  git,
  gitCapture,
  limparWorkdirs,
  novoRepo,
  tsxLoader,
} from "./helpers/controle-negativo-repo.js";

afterEach(limparWorkdirs);

const ANTIGAS =
  "## [0.0.11] - 2026-01-01\n\n### Fixed\n\n- fix: antigo (#1)  \n\n\n" +
  "## [0.0.10] - 2025-12-01\n\ntexto livre de versão antiga\n";

// Para as provas de formato: o arquivo inteiro precisa passar no prettier.
const FORMATADAS = "## [0.0.11] - 2026-01-01\n\n### Fixed\n\n- fix: antigo (#1)\n";

const NOVA =
  "## [0.0.12] - 2026-02-02\n\n### Added\n\n- feat: a (#10)\n\n" + "### Fixed\n\n- fix: b (#11)\n";

const comUnreleased = (corpo: string, antigas = ANTIGAS): string =>
  `# Changelog\n\n## [Unreleased]\n${corpo}\n${antigas}`;

describe("insertChangelogSection — [Unreleased]", () => {
  it("junta os itens no grupo certo, sem perder grupo de um lado só", () => {
    const corpo =
      "\n### Security\n\n- nota de segurança\n\n### Fixed\n\n- correção manual (#11)\n" +
      "  continuação\n  - subitem\n\n### Docs\n\n- guia manual\n";

    expect(insertChangelogSection(comUnreleased(corpo), NOVA)).toBe(
      "# Changelog\n\n## [0.0.12] - 2026-02-02\n\n### Added\n\n- feat: a (#10)\n\n" +
        "### Fixed\n\n- correção manual (#11)\n  continuação\n  - subitem\n" +
        "- fix: b (#11)\n\n### Docs\n\n- guia manual\n\n" +
        `### Security\n\n- nota de segurança\n\n${ANTIGAS}`,
    );
  });

  it.each([
    ["segundo parágrafo", "- um\n\n  outro parágrafo\n"],
    ["bloco de código", "- um\n\n  ```sh\n  # comentário\n\n  npm ci\n  ```\n"],
    ["tabela", "- um\n\n  | a   | b   |\n  | --- | --- |\n  | 1   | 2   |\n"],
    ["dois marcadores", "- um\n\n* dois\n"],
    ["bloco de código sem fechar", "- um\n\n  ```\n  solto\n"],
  ])("item com %s sai no formato do prettier", async (_nome, itens) => {
    const saida = insertChangelogSection(
      comUnreleased(`\n### Fixed\n\n${itens}`, FORMATADAS),
      NOVA,
    );

    await expect(check(saida, { parser: "markdown", printWidth: 100 })).resolves.toBe(true);
    const nova = saida.slice(0, saida.indexOf("## [0.0.11]"));
    for (const linha of itens.split("\n")) expect(nova).toContain(linha.replace(/^\* /, ""));
    expect(nova.indexOf("um")).toBeGreaterThan(nova.indexOf("### Fixed"));
    expect(nova.indexOf("fix: b (#11)")).toBeGreaterThan(nova.indexOf("um"));
    expect(saida.endsWith(FORMATADAS)).toBe(true);
  });

  it.each([
    ["grupo", "\n### Added\n\n- a\n\n ### Fixed\n\n- b\n", 9],
    ["grupo com 3 espaços", "\n### Added\n\n- a\n   ### Fixed\n- b\n", 8],
    ["versão", "\n### Added\n\n- a\n\n ## [0.0.9] - 2025-01-01\n\n- b\n", 9],
  ])("recusa título indentado de %s, com a linha", (_nome, corpo, linha) => {
    expect(() => insertChangelogSection(comUnreleased(corpo), NOVA)).toThrow(
      new RegExp(`^RELEASE_CHANGELOG_UNRELEASED_UNEXPECTED:linha ${String(linha)}:`),
    );
  });

  it.each([
    [
      "Unreleased",
      "# Changelog\n\n## [Unreleased] <!-- nota -->\n",
      /:linha 3: o título precisa ser exatamente/,
    ],
    [
      "grupo indentado",
      comUnreleased("\n### Added\n\n- manual\n  ### Fixed <!-- nota -->\n"),
      /:linha 8: título indentado/,
    ],
  ])("recusa título real de %s com comentário inline", (_caso, changelog, erro) => {
    expect(() => insertChangelogSection(changelog, NOVA)).toThrow(erro);
  });

  it("preserva comentário inline no texto de um item", () => {
    const corpo = "\n### Added\n\n- manual <!-- nota -->\n";
    expect(insertChangelogSection(comUnreleased(corpo), NOVA)).toContain("- manual <!-- nota -->");
  });

  it("recusa [Unreleased] abaixo de uma versão indentada", () => {
    const existente = "# Changelog\n\n ## [0.0.11] - 2026-01-01\n\n## [Unreleased]\n";

    expect(() => insertChangelogSection(existente, NOVA)).toThrow(/:linha 5:/);
  });

  it.each([
    [
      "bloco de código de versão antiga",
      `# Changelog\n\n${ANTIGAS}\n\`\`\`md\n## [Unreleased]\n\`\`\`\n`,
    ],
    [
      "item de versão antiga com bloco de código",
      `# Changelog\n\n${ANTIGAS}\n- x\n\n  ~~~\n  ## Unreleased\n  ~~~\n`,
    ],
    ["título de nível 3", `# Changelog\n\n${ANTIGAS}\n### Unreleased features\n`],
  ])("não confunde %s com [Unreleased]", (_nome, existente) => {
    const antigas = existente.slice("# Changelog\n\n".length);

    expect(insertChangelogSection(existente, NOVA)).toBe(`# Changelog\n\n${NOVA}\n${antigas}`);
  });

  it("cerca com texto depois não fecha o bloco de código", () => {
    const bloco = "```\n```sh\n## [Unreleased]\n```\n";
    const existente = `# Changelog\n\n${ANTIGAS}\n${bloco}`;

    expect(insertChangelogSection(existente, NOVA)).toBe(
      `# Changelog\n\n${NOVA}\n${ANTIGAS}\n${bloco}`,
    );
  });

  it("cerca de item sem fechar não alcança além do próximo título", () => {
    const existente = `# Changelog\n\n${ANTIGAS}\n- x\n\n  \`\`\`\n\n## [Unreleased]\n\n  \`\`\`\n`;

    expect(() => insertChangelogSection(existente, NOVA)).toThrow(/abaixo de uma versão/);
  });

  it("recusa [Unreleased] indentado", () => {
    expect(() => insertChangelogSection("# Changelog\n\n  ## [Unreleased]\n", NOVA)).toThrow(
      /:linha 3: o título precisa ser exatamente/,
    );
  });

  it("título ### no preâmbulo não é uma versão", () => {
    const existente = "# Changelog\n\n### Como ler\n\n## [Unreleased]\n";

    expect(insertChangelogSection(existente, "## [0.0.12] - 2026-02-02\n")).toBe(
      "# Changelog\n\n### Como ler\n\n## [0.0.12] - 2026-02-02\n",
    );
  });

  it("aceita ## com 4 espaços ou mais, que é código dentro do item", () => {
    const corpo = "\n### Fixed\n\n- um\n\n      ## exemplo\n";

    expect(insertChangelogSection(comUnreleased(corpo), NOVA)).toContain("      ## exemplo\n");
  });

  it("aceita título de nível 4 indentado como continuação de um item", () => {
    const corpo = "\n### Fixed\n\n- manual\n\n  #### h4\n";

    const saida = insertChangelogSection(comUnreleased(corpo), NOVA);

    expect(saida).toContain("- manual\n\n  #### h4\n");
  });

  it("recusa título indentado fora de um bloco fechado e mantém a linha original", () => {
    const corpo = "\n### Fixed\n\n- manual\n\n  ```\n  ## exemplo\n\n  ```\n\n  ### Docs\n";

    expect(() => insertChangelogSection(comUnreleased(corpo), NOVA)).toThrow(
      'RELEASE_CHANGELOG_UNRELEASED_UNEXPECTED:linha 14: título indentado "  ### Docs"',
    );
  });

  it("não lê o modelo de versão comentado no preâmbulo como versão", () => {
    const preambulo = "<!--\n## [x.y.z] - data\n## [Unreleased]\n-->\n\n";
    const existente = `# Changelog\n\n${preambulo}## [Unreleased]\n\n### Fixed\n\n- manual\n`;

    expect(insertChangelogSection(existente, "## [0.0.12] - 2026-02-02\n")).toBe(
      `# Changelog\n\n${preambulo}## [0.0.12] - 2026-02-02\n\n### Fixed\n\n- manual\n`,
    );
  });

  it.each([
    ["bloco de código sem fechar", "```\n"],
    ["comentário sem fechar", "<!--\n"],
    ["bloco de código de item que não fecha", "- x\n\n  ```\n"],
  ])("%s não esconde um [Unreleased] abaixo da versão", (_nome, abertura) => {
    const existente = `# Changelog\n\n${ANTIGAS}\n${abertura}\n## [Unreleased]\n`;

    expect(() => insertChangelogSection(existente, NOVA)).toThrow(/abaixo de uma versão/);
  });

  it("aceita espaços no fim dos títulos e continuação com tabulação", () => {
    const existente =
      "# Changelog\n\n## [Unreleased]  \n\n### Fixed  \n\n- manual\n\tcontinuação\n";

    expect(insertChangelogSection(existente, NOVA)).toContain(
      "### Fixed\n\n- manual\n  continuação\n- fix: b (#11)\n",
    );
  });

  it("arquivo sem quebra de linha no fim não perde o último item", () => {
    const existente = "# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- manual";

    expect(insertChangelogSection(existente, "## [0.0.12] - 2026-02-02\n\n\n")).toBe(
      "# Changelog\n\n## [0.0.12] - 2026-02-02\n\n### Fixed\n\n- manual\n",
    );
  });

  it("junta grupo repetido em [Unreleased] na ordem escrita", () => {
    const corpo = "\n### Fixed\n\n- um\n\n### Fixed\n\n- dois\n";

    expect(insertChangelogSection(comUnreleased(corpo), "## [0.0.12] - 2026-02-02\n")).toBe(
      `# Changelog\n\n## [0.0.12] - 2026-02-02\n\n### Fixed\n\n- um\n- dois\n\n${ANTIGAS}`,
    );
  });

  it.each([
    ["vazio", ""],
    ["só com linhas em branco", "\n\n  \n"],
    ["só com grupo sem item", "\n### Fixed\n\n"],
  ])("remove [Unreleased] %s", (_nome, corpo) => {
    expect(insertChangelogSection(comUnreleased(corpo), NOVA)).toBe(
      `# Changelog\n\n${NOVA}\n${ANTIGAS}`,
    );
  });

  it("sem [Unreleased] o resultado é a seção acima das versões antigas", () => {
    expect(insertChangelogSection(`# Changelog\n\n${ANTIGAS}`, NOVA)).toBe(
      `# Changelog\n\n${NOVA}\n${ANTIGAS}`,
    );
  });

  it("sem itens a incorporar, a seção recebida entra como veio", () => {
    const livre = "## [0.0.12] - 2026-02-02\n\nTexto de abertura.\n";

    expect(insertChangelogSection(comUnreleased("\n"), livre)).toBe(
      `# Changelog\n\n${livre}\n${ANTIGAS}`,
    );
  });

  it("mantém no lugar o texto que antecede [Unreleased]", () => {
    const existente = "# Changelog\n\nApresentação.\n\n## [Unreleased]\n\n### Fixed\n\n- manual\n";

    expect(insertChangelogSection(existente, "## [0.0.12] - 2026-02-02\n")).toBe(
      "# Changelog\n\nApresentação.\n\n## [0.0.12] - 2026-02-02\n\n### Fixed\n\n- manual\n",
    );
  });

  it.each([
    ["texto solto antes de grupo", "\nnota solta\n", 5],
    ["item fora de grupo", "\n- item sem grupo\n", 5],
    ["parágrafo dentro de grupo", "\n### Fixed\n\nparágrafo\n", 7],
    ["linha quebrada sem indentação", "\n### Fixed\n\n- item\nresto\n", 8],
    ["texto indentado sem item", "\n### Fixed\n\n  solto\n", 7],
    ["título de nível 4", "\n### Fixed\n\n- item\n#### Sub\n", 8],
    ["comentário HTML", "\n<!-- lembrete -->\n", 5],
  ])("recusa %s, com a linha", (_nome, corpo, linha) => {
    expect(() => insertChangelogSection(comUnreleased(corpo), NOVA)).toThrow(
      new RegExp(`^RELEASE_CHANGELOG_UNRELEASED_UNEXPECTED:linha ${String(linha)}:`),
    );
  });

  it.each([
    ["abaixo de uma versão", `# Changelog\n\n${ANTIGAS}\n## [Unreleased]\n`],
    ["repetido", "# Changelog\n\n## [Unreleased]\n\n## [Unreleased]\n"],
    ["com sufixo", "# Changelog\n\n## [Unreleased] - em breve\n"],
    ["sem colchetes", "# Changelog\n\n## Unreleased\n"],
    ["em outra caixa", "# Changelog\n\n## [UNRELEASED]\n"],
    ["sem espaço", "# Changelog\n\n##[Unreleased]\n"],
  ])("recusa título [Unreleased] %s", (_nome, existente) => {
    expect(() => insertChangelogSection(existente, NOVA)).toThrow(
      /^RELEASE_CHANGELOG_UNRELEASED_UNEXPECTED:linha \d+:/,
    );
  });
});

function repoDeRelease(changelog: string): string {
  const dir = novoRepo({
    packageJsonText: `${JSON.stringify({ name: "fake", version: "0.0.11" }, null, 2)}\n`,
  });
  writeFileSync(join(dir, "CHANGELOG.md"), changelog);
  writeFileSync(
    join(dir, "package-lock.json"),
    '{"name":"fake","version":"0.0.11","lockfileVersion":3,"packages":{"":{"version":"0.0.11"}}}\n',
  );
  commitTudo(dir, "chore: inicial");
  git(dir, ["checkout", "-b", "feat/11-b"]);
  writeFileSync(join(dir, "b.txt"), "b\n");
  commitTudo(dir, "fix: b");
  git(dir, ["checkout", "main"]);
  git(dir, ["merge", "--no-ff", "-m", "Merge pull request #11", "-m", "fix: b", "feat/11-b"]);
  git(dir, ["checkout", "-b", "release/0.0.12"]);
  return dir;
}

function estadoRelease(dir: string) {
  return {
    head: gitCapture(dir, ["rev-parse", "HEAD"]),
    status: gitCapture(dir, ["status", "--porcelain"]),
    arquivos: ["package.json", "package-lock.json", "CHANGELOG.md"].map((nome) =>
      readFileSync(join(dir, nome)),
    ),
  };
}

describe("runRelease — [Unreleased]", () => {
  it("commita o CHANGELOG com os itens manuais na versão nova", () => {
    const dir = repoDeRelease(comUnreleased("\n### Fixed\n\n- manual (#11)\n"));

    const result = runRelease({ cwd: dir, arg: "patch", now: new Date("2026-02-02T00:00:00Z") });

    const secao = "## [0.0.12] - 2026-02-02\n\n### Fixed\n\n- manual (#11)\n- fix: b (#11)\n";
    expect(result.changelogSection).toBe(secao);
    expect(readFileSync(join(dir, "CHANGELOG.md"), "utf8")).toBe(
      `# Changelog\n\n${secao}\n${ANTIGAS}`,
    );
    expect(gitCapture(dir, ["status", "--porcelain"])).toBe("");
  });

  it("item de vários parágrafos é commitado no formato do prettier", async () => {
    const corpo = "\n### Fixed\n\n- um\n\n  outro parágrafo\n";
    const dir = repoDeRelease(comUnreleased(corpo, FORMATADAS));

    runRelease({ cwd: dir, arg: "patch" });

    const saida = readFileSync(join(dir, "CHANGELOG.md"), "utf8");
    await expect(check(saida, { parser: "markdown", printWidth: 100 })).resolves.toBe(true);
  });

  it.each([
    {
      nome: "bloco de código",
      bloco: "  ```md\n  ## exemplo de versão\n\n  ### exemplo de grupo\n  ```",
    },
    {
      nome: "comentário fechado",
      bloco: "  <!--\n  ## exemplo de versão\n\n  ### exemplo de grupo\n  -->",
    },
    {
      nome: "bloco aberto um espaço além do conteúdo",
      bloco: "   ```md\n  ## exemplo de versão\n\n  ### exemplo de grupo\n   ```",
      formatado: "  ```md\n  ## exemplo de versão\n\n  ### exemplo de grupo\n  ```",
    },
    {
      nome: "comentário aberto um espaço além do conteúdo",
      bloco: "   <!--\n  ## exemplo de versão\n\n  ### exemplo de grupo\n   -->",
      formatado: "   <!--\n  ## exemplo de versão\n  \n  ### exemplo de grupo\n   -->",
    },
  ])("leva $nome com títulos indentados para a seção nova", ({ bloco, formatado = bloco }) => {
    const nota = `- manual\n\n${bloco}\n\n- nota seguinte`;
    const dir = repoDeRelease(comUnreleased(`\n### Fixed\n\n${nota}\n`));

    const result = runRelease({ cwd: dir, arg: "patch", now: new Date("2026-02-02T00:00:00Z") });

    const secao =
      `## [0.0.12] - 2026-02-02\n\n### Fixed\n\n- manual\n\n${formatado}\n\n` +
      "- nota seguinte\n- fix: b (#11)\n";
    expect(result.changelogSection).toBe(secao);
    expect(readFileSync(join(dir, "CHANGELOG.md"), "utf8")).toBe(
      `# Changelog\n\n${secao}\n${ANTIGAS}`,
    );
    expect(gitCapture(dir, ["status", "--porcelain"])).toBe("");
  });

  it.each([
    {
      nome: "cerca aberta com tabulação",
      item: "- manual",
      bloco: "\t```md\n  ## exemplo\n  ```",
      formatado: "  ```md\n  ## exemplo\n  ```",
    },
    {
      nome: "comentário aberto com tabulação",
      item: "- manual",
      bloco: "\t<!--\n  ### exemplo\n  -->",
      formatado: "    <!--\n  ### exemplo\n  -->",
    },
    {
      nome: "recuo misto de três colunas além do item com asterisco",
      item: "* manual",
      bloco: " \t ```md\n  ## exemplo\n  ```",
      formatado: "  ```md\n  ## exemplo\n  ```",
      marcador: "*",
    },
    {
      nome: "recuo misto no limite de um marcador com dois espaços",
      item: "-  manual",
      bloco: "\t  ```md\n   ### exemplo\n   ```",
      formatado: "  ```md\n  ### exemplo\n  ```",
    },
    {
      nome: "cerca de crases com fechamento mais longo e crase no conteúdo",
      item: "- manual",
      bloco: "  ````md\n  ## exemplo `literal`\n  `````",
      formatado: "  ```md\n  ## exemplo `literal`\n  ```",
    },
    {
      nome: "cerca de tis com crase no conteúdo",
      item: "- manual",
      bloco: "  ~~~md\n  ## exemplo `literal`\n  ~~~",
      formatado: "  ```md\n  ## exemplo `literal`\n  ```",
    },
    {
      nome: "uma abertura de tis escrita como exemplo dentro de outra cerca",
      item: "- manual",
      bloco: "  ````text\n  ## exemplo\n  ~~~md`\n  ````",
      formatado: "  ```text\n  ## exemplo\n  ~~~md`\n  ```",
    },
  ])("preserva $nome ao formatar a seção", async ({ item, bloco, formatado, marcador = "-" }) => {
    const nota = `${item}\n\n${bloco}\n\n- nota seguinte\n`;
    const dir = repoDeRelease(comUnreleased(`\n### Fixed\n\n${nota}`));

    const { changelogSection } = runRelease({
      cwd: dir,
      arg: "patch",
      now: new Date("2026-02-02T00:00:00Z"),
    });

    expect(changelogSection).toBe(
      `## [0.0.12] - 2026-02-02\n\n### Fixed\n\n- manual\n\n${formatado}\n\n` +
        `${marcador} nota seguinte\n${marcador} fix: b (#11)\n`,
    );
    await expect(check(changelogSection, { parser: "markdown", printWidth: 100 })).resolves.toBe(
      true,
    );
  });

  it.each([
    ["cerca", "```md\n  ## versão\n  ```"],
    ["comentário", "<!--\n  ### grupo\n  -->"],
  ])("preserva %s aberto logo após o marcador do item", (_nome, bloco) => {
    const nota = `- ${bloco}\n- nota seguinte\n`;
    const dir = repoDeRelease(comUnreleased(`\n### Fixed\n\n${nota}`));

    const result = runRelease({ cwd: dir, arg: "patch", now: new Date("2026-02-02T00:00:00Z") });

    expect(result.changelogSection).toBe(
      `## [0.0.12] - 2026-02-02\n\n### Fixed\n\n${nota}- fix: b (#11)\n`,
    );
  });

  it.each([
    ["cerca", "-", "```md\n  ## exemplo\n  ```"],
    ["cerca", "- ", "```md\n  ## exemplo\n  ```"],
    ["comentário", "-", "<!--\n  ### exemplo\n  -->"],
    ["comentário", "- ", "<!--\n  ### exemplo\n  -->"],
  ])("leva %s logo abaixo do marcador %j sozinho", (_nome, marcador, bloco) => {
    const outroExemplo = "  ```text\n  ### segundo exemplo\n  texto literal\n  ```";
    const nota = `${marcador}\n  ${bloco}\n\n- nota seguinte\n\n${outroExemplo}\n`;
    const dir = repoDeRelease(comUnreleased(`\n### Fixed\n\n${nota}`));

    const result = runRelease({ cwd: dir, arg: "patch", now: new Date("2026-02-02T00:00:00Z") });

    const secao =
      `## [0.0.12] - 2026-02-02\n\n### Fixed\n\n- ${bloco}\n` +
      `- nota seguinte\n\n${outroExemplo}\n\n- fix: b (#11)\n`;
    expect(result.changelogSection).toBe(secao);
    expect(readFileSync(join(dir, "CHANGELOG.md"), "utf8")).toBe(
      `# Changelog\n\n${secao}\n${ANTIGAS}`,
    );
  });

  it.each([
    ["título literal em Markdown", "  ```md\n  ## exemplo ##\n  ```"],
    ["espaços literais no código", "  ```text\n  ## exemplo\n  literal  \n  ```"],
    ["espaços literais no comentário", "  <!--\n  ### exemplo\n  literal  \n  -->"],
  ])("recusa a alteração de %s pelo prettier antes de escrever", (_nome, bloco) => {
    const nota = `- manual\n\n${bloco}\n\n- nota seguinte\n`;
    const dir = repoDeRelease(comUnreleased(`\n### Fixed\n\n${nota}`));
    const antes = estadoRelease(dir);

    expect(() => runRelease({ cwd: dir, arg: "patch" })).toThrow(
      /^RELEASE_CHANGELOG_FORMAT_FAILED:prettier alterou o conteúdo literal do exemplo/,
    );
    expect(estadoRelease(dir)).toEqual(antes);
  });

  it("recusa cerca Markdown que o prettier fecha antes do título literal", () => {
    const bloco = "  ~~~~md\n  ~~~\n  ## exemplo\n  ~~~~~";
    const nota = `- manual\n\n${bloco}\n\n- nota seguinte\n`;
    const dir = repoDeRelease(comUnreleased(`\n### Fixed\n\n${nota}`));
    const antes = estadoRelease(dir);

    expect(() => runRelease({ cwd: dir, arg: "patch" })).toThrow(
      /^RELEASE_CHANGELOG_FORMAT_FAILED:prettier alterou/,
    );
    expect(estadoRelease(dir)).toEqual(antes);
  });

  it("preserva a cerca de texto com marcador mais curto, linha vazia e H4 literais", () => {
    const corpo = "  ~~~\n  ## exemplo\n\n  ### grupo exemplo\n  #### nível quatro";
    const nota = `- manual\n\n  ~~~~text\n${corpo}\n  ~~~~~\n\n- nota seguinte\n`;
    const dir = repoDeRelease(comUnreleased(`\n### Fixed\n\n${nota}`));

    const result = runRelease({ cwd: dir, arg: "patch" });

    expect(result.changelogSection).toContain(
      `- manual\n\n  \`\`\`text\n${corpo}\n  \`\`\`\n\n- nota seguinte\n`,
    );
  });

  it.each([
    ["uma citação", "  > ```md\n  >   ## exemplo ##\n  > ```"],
    ["uma citação sem fechamento explícito", "  > ```md\n  >   ## exemplo ##"],
    ["uma citação dupla", "  > > ```md\n  > >   ## exemplo ##\n  > > ```"],
    ["uma citação de um subitem", "  - subitem\n\n    > ```md\n    >   ## exemplo ##\n    > ```"],
  ])("recusa mudança literal de uma cerca Markdown em %s", (_caso, bloco) => {
    const nota = `- manual\n\n${bloco}\n\n- nota seguinte`;
    const dir = repoDeRelease(comUnreleased(`\n### Fixed\n\n${nota}\n`));
    const antes = estadoRelease(dir);

    expect(() => runRelease({ cwd: dir, arg: "patch" })).toThrow(
      /^RELEASE_CHANGELOG_FORMAT_FAILED:prettier alterou o conteúdo literal/,
    );
    expect(estadoRelease(dir)).toEqual(antes);
  });

  it.each([
    ["citação", "  > ```text\n  >   ## exemplo ##\n  > ```", "  >   ## exemplo ##"],
    ["citação sem fechamento", "  > ```text\n  >   ## exemplo ##", "  >   ## exemplo ##"],
    [
      "citações e subitem ordenado",
      "  > > 1. ```text\n  > >    ### exemplo ##\n  > >    ````",
      "### exemplo ##",
    ],
    ["comentário em citação", "  > <!--\n  >   ### exemplo ##\n  > -->", "  >   ### exemplo ##"],
    [
      "subitem aberto após linha vazia",
      "  *\n    ```text\n    ## exemplo\n    ```",
      "    ## exemplo",
    ],
    [
      "delimitador e NBSP no conteúdo",
      "  ```text\n  ## exemplo\n  ```\u00a0\n  ### dentro\n  ``` \t",
      "  ## exemplo\n  ```\u00a0\n  ### dentro",
    ],
  ])("preserva conteúdo de exemplo com %s", (_caso, bloco, trecho) => {
    const nota = `- manual\n\n${bloco}\n\n- nota seguinte`;
    const dir = repoDeRelease(comUnreleased(`\n### Fixed\n\n${nota}\n`));

    const { changelogSection } = runRelease({ cwd: dir, arg: "patch" });

    expect(changelogSection).toContain(trecho);
    expect(changelogSection).toContain("- nota seguinte");
  });

  it.each(["*", "* "])("mantém %j no parágrafo e aceita a cerca do item", (asterisco) => {
    const nota = `- manual\n  ${asterisco}\n\n    \`\`\`text\n  ## exemplo\n    \`\`\`\n\n- nota seguinte`;
    const dir = repoDeRelease(comUnreleased(`\n### Fixed\n\n${nota}\n`));

    const { changelogSection } = runRelease({ cwd: dir, arg: "patch" });

    expect(changelogSection).toContain("- manual *");
    expect(changelogSection).toContain("  ```text\n  ## exemplo\n  ```");
    expect(changelogSection).toContain("- nota seguinte");
  });

  it("aceita o título literal quando a configuração do prettier o preserva", () => {
    const bloco = "  ```md\n  ## exemplo ##\n  ```";
    const nota = `- manual\n\n${bloco}\n\n- nota seguinte\n`;
    const dir = repoDeRelease(comUnreleased(`\n### Fixed\n\n${nota}`));
    writeFileSync(join(dir, ".prettierrc"), '{"embeddedLanguageFormatting":"off"}');
    commitTudo(dir, "chore: configure a formatação do repositório sintético");

    const result = runRelease({ cwd: dir, arg: "patch" });

    expect(result.changelogSection).toContain(nota);
  });

  it.each([
    ["título fora da cerca", "- manual\n\n  ```md\n ## versão\n  ```", " ## versão", 10],
    ["título fora do comentário", "- manual\n\n  <!--\n ### grupo\n  -->", " ### grupo", 10],
    ["cerca toda fora do item", "- manual\n\n ```md\n ## versão\n ```", " ## versão", 10],
    ["comentário todo fora do item", "- manual\n\n <!--\n ### grupo\n -->", " ### grupo", 10],
    ["cerca fecha fora do item", "- manual\n\n  ```md\n  ## versão\n ```", "  ## versão", 10],
    ["comentário fecha fora do item", "- manual\n\n  <!--\n  ### grupo\n -->", "  ### grupo", 10],
    [
      "recuo misto de quatro colunas além do item",
      "- manual\n\n \t  ```md\n  ## versão\n  ```",
      "  ## versão",
      10,
    ],
    [
      "crase na informação da abertura",
      "- manual\n\n  ```md`\n  ## versão\n  ```",
      "  ## versão",
      10,
    ],
    [
      "crase na informação de cerca aberta junto ao marcador",
      "- ```md meta`\n  ## versão\n  ```",
      "  ## versão",
      8,
    ],
    [
      "cerca sem fechamento ASCII",
      "- manual\n\n  ```text\n  ## versão\n  ```\u00a0",
      "  ## versão",
      10,
    ],
    [
      "cerca só com falso fechamento recuado como conteúdo",
      "- manual\n\n  ```text\n  ## versão\n      ```",
      "  ## versão",
      10,
    ],
    [
      "cerca fechada com outro marcador",
      "- manual\n\n  ```md\n  ## versão\n  ~~~",
      "  ## versão",
      10,
    ],
    [
      "cerca com fechamento mais curto",
      "- manual\n\n  ````md\n  ## versão\n  ```",
      "  ## versão",
      10,
    ],
    [
      "cerca com texto no fechamento",
      "- manual\n\n  ```md\n  ## versão\n  ```texto",
      "  ## versão",
      10,
    ],
    [
      "cerca que abre com quatro espaços além do recuo do item",
      "- manual\n\n      ```md\n  ## versão\n      ```",
      "  ## versão",
      10,
    ],
    [
      "cerca que fecha com quatro espaços além do recuo do item",
      "- manual\n\n  ```md\n  ## versão\n      ```",
      "  ## versão",
      10,
    ],
    [
      "cerca que termina no item seguinte",
      "- manual\n\n  ```md\n  ## versão\n\n- próximo\n\n  ```",
      "  ## versão",
      10,
    ],
    [
      "título abaixo do recuo de um marcador com três espaços",
      "-   manual\n\n    ```md\n   ### grupo\n    ```",
      "   ### grupo",
      10,
    ],
    [
      "título que saiu do subitem",
      "- manual\n\n  - subitem\n\n    ```md\n   ### grupo\n    ```",
      "   ### grupo",
      12,
    ],
  ])("recusa %s antes de escrever", (_nome, nota, titulo, linha) => {
    const dir = repoDeRelease(comUnreleased(`\n### Fixed\n\n${nota}\n`));
    const antes = estadoRelease(dir);

    expect(() => runRelease({ cwd: dir, arg: "patch" })).toThrow(
      `RELEASE_CHANGELOG_UNRELEASED_UNEXPECTED:linha ${String(linha)}: título indentado ${JSON.stringify(titulo)}`,
    );
    expect(estadoRelease(dir)).toEqual(antes);
  });

  it.each([
    ["crase no idioma após tis", "~~~", "md`"],
    ["crase nos metadados após tis", "~~~", "md meta`"],
    ["crase cercando a anotação após tis", "~~~", "md `nota`"],
    ["entidade decimal nos metadados após tis", "~~~", "md &#96;nota&#96;"],
    ["entidade hexadecimal nos metadados após crases", "```", "md &#x60;nota&#x60;"],
  ])("recusa a formatação que corrompe uma cerca com %s", (_nome, cerca, informacao) => {
    const nota = `- manual\n\n  ${cerca}${informacao}\n  ## exemplo\n  ${cerca}\n\n- nota seguinte\n`;
    const dir = repoDeRelease(comUnreleased(`\n### Fixed\n\n${nota}`));
    const antes = estadoRelease(dir);

    expect(() => runRelease({ cwd: dir, arg: "patch" })).toThrow(
      /^RELEASE_CHANGELOG_FORMAT_FAILED:prettier .+crase/,
    );
    expect(estadoRelease(dir)).toEqual(antes);
  });

  it("recusa antes de escrever quando o prettier não formata a seção", () => {
    const dir = repoDeRelease(comUnreleased(""));
    writeFileSync(join(dir, ".prettierrc"), "{ inválido");
    commitTudo(dir, "chore: prettierrc quebrado");

    expect(() => runRelease({ cwd: dir, arg: "patch" })).toThrow(/RELEASE_CHANGELOG_FORMAT_FAILED/);
    expect(gitCapture(dir, ["status", "--porcelain"])).toBe("");
  });

  it("recusa conteúdo não interpretável antes de escrever em disco ou no git", () => {
    const changelog = comUnreleased("\nnota solta\n");
    const dir = repoDeRelease(changelog);
    const head = gitCapture(dir, ["rev-parse", "HEAD"]);

    expect(() => runRelease({ cwd: dir, arg: "patch" })).toThrow(
      /RELEASE_CHANGELOG_UNRELEASED_UNEXPECTED/,
    );

    expect(readFileSync(join(dir, "CHANGELOG.md"), "utf8")).toBe(changelog);
    expect(gitCapture(dir, ["status", "--porcelain"])).toBe("");
    expect(gitCapture(dir, ["rev-parse", "HEAD"])).toBe(head);
  });
});

function executarComPrettierLocal(dir: string, fonte: string | null) {
  // Em .git, a cópia do script resolve só o prettier da fixture sem sujar a árvore.
  const pasta = join(dir, ".git", "fixture-prettier");
  mkdirSync(pasta);
  const script = join(pasta, "release.mts");
  copyFileSync(new URL("../scripts/release.ts", import.meta.url), script);
  writeFileSync(join(pasta, "package.json"), '{"type":"module"}\n');
  const exemplos = new URL("../scripts/release-examples.ts", import.meta.url);
  // O controle negativo também copia o script da base, anterior ao módulo auxiliar.
  if (existsSync(exemplos)) copyFileSync(exemplos, join(pasta, "release-examples.ts"));
  if (fonte !== null) {
    const pacote = join(pasta, "node_modules", "prettier");
    mkdirSync(join(pacote, "bin"), { recursive: true });
    writeFileSync(join(pacote, "package.json"), '{"name":"prettier"}\n');
    writeFileSync(join(pacote, "bin", "prettier.cjs"), fonte);
    mkdirSync(join(pacote, "plugins"));
    symlinkSync(
      createRequire(import.meta.url).resolve("prettier/plugins/markdown"),
      join(pacote, "plugins", "markdown.js"),
    );
  }
  return spawnSync(
    process.execPath,
    ["--no-global-search-paths", "--import", tsxLoader, realpathSync(script), "patch"],
    { cwd: dir, encoding: "utf8" },
  );
}

describe("runRelease — falhas do prettier", () => {
  it("aceita a informação com crase quando o formatador preserva a cerca de tis", () => {
    const bloco = "  ~~~md meta`\n  ## exemplo\n  ~~~";
    const dir = repoDeRelease(comUnreleased(`\n### Fixed\n\n- manual\n\n${bloco}\n`));
    const fonte = 'process.stdout.write(require("node:fs").readFileSync(0, "utf8"))';

    const result = executarComPrettierLocal(dir, fonte);

    expect(result.status).toBe(0);
    expect(readFileSync(join(dir, "CHANGELOG.md"), "utf8")).toContain(bloco);
  });

  it.each([
    ["remove o fechamento", "- manual\n\n  ```text\n  ## exemplo"],
    ["promove o exemplo para fora da lista", "- manual\n\n```text\n## exemplo\n```"],
    [
      "move o exemplo para outro item",
      "- manual\n\n- nota seguinte\n\n  ```text\n  ## exemplo\n  ```",
    ],
  ])("recusa quando a formatação %s", (_nome, saida) => {
    const nota = "- manual\n\n  ```text\n  ## exemplo\n  ```\n\n- nota seguinte\n";
    const dir = repoDeRelease(comUnreleased(`\n### Fixed\n\n${nota}`));
    const antes = estadoRelease(dir);
    const secao = `## [0.0.12] - 2026-02-02\n\n### Fixed\n\n${saida}\n`;

    const result = executarComPrettierLocal(dir, `process.stdout.write(${JSON.stringify(secao)})`);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("RELEASE_CHANGELOG_FORMAT_FAILED:prettier alterou a estrutura");
    expect(estadoRelease(dir)).toEqual(antes);
  });

  it.each([
    ["ausente", null, "não foi possível localizar o prettier"],
    ["encerrado por sinal", 'process.kill(process.pid, "SIGTERM")', "sinal SIGTERM"],
    ["saída acima do limite", 'process.stdout.write("x".repeat(2 * 1024 * 1024))', "ENOBUFS"],
    ["exit sem mensagem", 'process.stderr.write("  "); process.exitCode = 2', "código 2"],
    [
      "exit com mensagem",
      'process.stderr.write("configuração inválida"); process.exitCode = 2',
      "configuração inválida",
    ],
    ["saída vazia", "", "saída vazia"],
    ["saída só com espaços", 'process.stdout.write("  \\n")', "saída vazia"],
  ])("recusa prettier %s antes de escrever", (_nome, fonte, causa) => {
    const dir = repoDeRelease(comUnreleased("\n### Fixed\n\n- nota manual\n"));
    const antes = estadoRelease(dir);

    const result = executarComPrettierLocal(dir, fonte);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("release: RELEASE_CHANGELOG_FORMAT_FAILED:");
    expect(result.stderr).toContain(causa);
    expect(estadoRelease(dir)).toEqual(antes);
  });
});
