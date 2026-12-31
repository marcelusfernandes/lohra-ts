// `[Unreleased]` no corte de versão (issue #1227): os itens escritos à mão
// entram na seção da versão nova; o que o script não sabe interpretar recusa
// antes de qualquer escrita.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { insertChangelogSection, runRelease } from "../scripts/release.js";
import {
  commitTudo,
  git,
  gitCapture,
  limparWorkdirs,
  novoRepo,
} from "./helpers/controle-negativo-repo.js";

afterEach(limparWorkdirs);

const ANTIGAS =
  "## [0.0.11] - 2026-01-01\n\n### Fixed\n\n- fix: antigo (#1)  \n\n\n" +
  "## [0.0.10] - 2025-12-01\n\ntexto livre de versão antiga\n";

const NOVA =
  "## [0.0.12] - 2026-02-02\n\n### Added\n\n- feat: a (#10)\n\n" + "### Fixed\n\n- fix: b (#11)\n";

const comUnreleased = (corpo: string): string =>
  `# Changelog\n\n## [Unreleased]\n${corpo}\n${ANTIGAS}`;

describe("insertChangelogSection — [Unreleased]", () => {
  it("junta os itens no grupo certo, sem perder grupo de um lado só", () => {
    const corpo =
      "\n### Security\n\n- nota de segurança\n\n### Fixed\n\n- correção manual (#11)\n" +
      "  continuação\n\n  outro parágrafo\n  - subitem\n\n### Docs\n\n* guia manual\n";

    expect(insertChangelogSection(comUnreleased(corpo), NOVA)).toBe(
      "# Changelog\n\n## [0.0.12] - 2026-02-02\n\n### Added\n\n- feat: a (#10)\n\n" +
        "### Fixed\n\n- correção manual (#11)\n  continuação\n\n  outro parágrafo\n  - subitem\n" +
        "- fix: b (#11)\n\n### Docs\n\n* guia manual\n\n" +
        `### Security\n\n- nota de segurança\n\n${ANTIGAS}`,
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
  commitTudo(dir, "chore: inicial");
  git(dir, ["checkout", "-b", "feat/11-b"]);
  writeFileSync(join(dir, "b.txt"), "b\n");
  commitTudo(dir, "fix: b");
  git(dir, ["checkout", "main"]);
  git(dir, ["merge", "--no-ff", "-m", "Merge pull request #11", "-m", "fix: b", "feat/11-b"]);
  git(dir, ["checkout", "-b", "release/0.0.12"]);
  return dir;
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
