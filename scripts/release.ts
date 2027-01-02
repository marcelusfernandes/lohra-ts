#!/usr/bin/env node
// scripts/release.ts — `npm run release -- <patch|minor|major|x.y.z>` (issue
// #531/D2). Sem rede: usa `git log --merges` deste repositório, nunca `gh`
// nem `gh api` (contrato da issue). Fluxo completo em `docs/release.md`.
//
// `runRelease` (via `planRelease`) faz TODAS as validações e leituras — a
// fase de COMPUTE — antes de qualquer escrita em disco ou no git (fail-
// closed: nada muda se qualquer uma reprovar):
//   1. árvore de trabalho limpa (`git status --porcelain` vazio);
//   2. argumento de versão válido (`patch`/`minor`/`major`/`x.y.z`);
//   3. a versão-alvo é maior que a atual (`RELEASE_VERSION_NOT_GREATER` —
//      só se aplica ao `x.y.z` explícito; bump sempre soma 1 em algum
//      componente);
//   4. branch atual é exatamente `release/<versão-alvo>` — nunca `main`
//      (causa própria `RELEASE_BRANCH_MAIN`) nem qualquer outra branch
//      (`RELEASE_BRANCH_MISMATCH`);
//   5. `CHANGELOG.md` existente (se houver) começa exatamente por
//      `# Changelog\n` — senão `RELEASE_CHANGELOG_HEADER_UNEXPECTED`, para
//      nunca descartar conteúdo (achado do revisor na PR #546, rodada 1);
//   6. `## [Unreleased]`, se houver, é o primeiro título `## ` e só tem
//      grupos `###` com itens — senão
//      `RELEASE_CHANGELOG_UNRELEASED_UNEXPECTED` (#1227).
//
// Só depois da fase de COMPUTE inteira ter sucesso é que a fase WRITE roda:
// bump em `package.json` e, se existir, `package-lock.json` (só as duas
// ocorrências do pacote raiz — `version` de topo e `packages[""].version`
// — nunca as `version` de dependências aninhadas); a seção nova do
// `CHANGELOG.md` (gerada a partir dos merges `--first-parent` desde a
// última tag `v*`, ou desde o início se não houver tag nenhuma) entra no
// topo do arquivo, acima das versões anteriores e no lugar do
// `[Unreleased]`, cujos itens ela recebe; tudo commitado como
// `chore(release): v<versão>`. NUNCA cria tag — isso é do owner ou do
// workflow de D7, sobre o merge commit da PR de release (`docs/release.md`).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export type BumpKind = "patch" | "minor" | "major";

export type ParsedVersionArg =
  | { readonly kind: "bump"; readonly bump: BumpKind }
  | { readonly kind: "explicit"; readonly version: string };

export interface MergedPr {
  readonly number: string | null;
  readonly title: string;
}

export interface RunReleaseOptions {
  readonly cwd: string;
  readonly arg: string | undefined;
  readonly now?: Date;
}

export interface RunReleaseResult {
  readonly version: string;
  readonly previousVersion: string;
  readonly changelogSection: string;
}

const SEMVER_RE = /^\d+\.\d+\.\d+$/;

export function parseVersionArg(arg: string | undefined): ParsedVersionArg {
  if (arg === "patch" || arg === "minor" || arg === "major") return { kind: "bump", bump: arg };
  if (arg !== undefined && SEMVER_RE.test(arg)) return { kind: "explicit", version: arg };
  const recebido = arg === undefined ? "(nenhum argumento)" : arg;
  throw new Error(`RELEASE_INVALID_VERSION:${recebido} — use patch|minor|major ou x.y.z`);
}

interface Semver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

function parseSemver(version: string): Semver | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  const majorText = match?.[1];
  const minorText = match?.[2];
  const patchText = match?.[3];
  if (majorText === undefined || minorText === undefined || patchText === undefined) return null;
  return { major: Number(majorText), minor: Number(minorText), patch: Number(patchText) };
}

export function computeNextVersion(currentVersion: string, parsed: ParsedVersionArg): string {
  if (parsed.kind === "explicit") return parsed.version;
  const current = parseSemver(currentVersion);
  if (current === null) throw new Error(`RELEASE_INVALID_CURRENT_VERSION:${currentVersion}`);
  if (parsed.bump === "major") return `${String(current.major + 1)}.0.0`;
  if (parsed.bump === "minor") return `${String(current.major)}.${String(current.minor + 1)}.0`;
  return `${String(current.major)}.${String(current.minor)}.${String(current.patch + 1)}`;
}

/**
 * Recusa regressão de versão: `x.y.z` explícito ≤ à versão atual (bump
 * `patch`/`minor`/`major` sempre soma 1 em algum componente e nunca cai
 * aqui — a checagem só existe para o caso explícito). Achado do revisor na
 * PR #546, rodada 1: `computeNextVersion("0.0.11", "0.0.1")` devolvia
 * `"0.0.1"` sem recusa nenhuma; só o nome da branch (`release/0.0.1`, que o
 * operador também controla) impedia a regressão de verdade.
 */
export function assertVersionIsGreater(currentVersion: string, targetVersion: string): void {
  const current = parseSemver(currentVersion);
  const target = parseSemver(targetVersion);
  if (current === null) throw new Error(`RELEASE_INVALID_CURRENT_VERSION:${currentVersion}`);
  if (target === null) throw new Error(`RELEASE_INVALID_CURRENT_VERSION:${targetVersion}`);
  const isGreater =
    target.major !== current.major
      ? target.major > current.major
      : target.minor !== current.minor
        ? target.minor > current.minor
        : target.patch > current.patch;
  if (!isGreater) {
    throw new Error(`RELEASE_VERSION_NOT_GREATER:${targetVersion}:current:${currentVersion}`);
  }
}

interface GitOutcome {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

// `SpawnSyncReturns<string>.stdout`/`.stderr` são tipados como sempre
// `string` em `@types/node`, mas quando o processo nem chega a rodar
// (ENOENT — `git` ausente do `PATH`) o Node devolve `undefined` de
// verdade. O cast é o que torna o fallback necessário aos olhos do
// `no-unnecessary-condition` (mesmo idioma de `scripts/provenance/check-ancestry.ts`).
function textoOuVazio(valor: string | undefined): string {
  return valor ?? "";
}

function runGit(cwd: string, args: readonly string[]): GitOutcome {
  const result = spawnSync("git", args as string[], { cwd, encoding: "utf8" });
  return {
    status: result.status ?? 1,
    stdout: textoOuVazio(result.stdout),
    stderr: textoOuVazio(result.stderr),
  };
}

export function isTreeClean(cwd: string): boolean {
  return runGit(cwd, ["status", "--porcelain"]).stdout.trim() === "";
}

export function currentBranch(cwd: string): string {
  return runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim();
}

export function validateReleaseBranch(branch: string, targetVersion: string): void {
  if (branch === "main") throw new Error("RELEASE_BRANCH_MAIN:recusa rodar em main");
  const expected = `release/${targetVersion}`;
  if (branch !== expected) {
    throw new Error(`RELEASE_BRANCH_MISMATCH:${branch}:esperava:${expected}`);
  }
}

export function lastReleaseTag(cwd: string): string | null {
  const outcome = runGit(cwd, ["tag", "--list", "v*", "--sort=-v:refname"]);
  const lines = outcome.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return lines[0] ?? null;
}

const RECORD_SEP = "\x1e";
const FIELD_SEP = "\x1f";
const PR_NUMBER_RE = /#(\d+)/;

/**
 * Merges alcançáveis por `--first-parent` (a cadeia principal da branch —
 * exatamente os merge commits de PR em `main`, nunca os merges internos de
 * uma feature branch com `origin/main` do passo 10c do fluxo de git) desde
 * `sinceTag` (exclusive) até `HEAD`, ou desde o início se `sinceTag` for
 * `null`. Sem rede: só `git log` local — nunca `gh`/`gh api`.
 */
export function mergesSince(cwd: string, sinceTag: string | null): readonly MergedPr[] {
  const range = sinceTag !== null ? `${sinceTag}..HEAD` : "HEAD";
  const outcome = runGit(cwd, [
    "log",
    "--first-parent",
    "--merges",
    `--format=%s${FIELD_SEP}%b${RECORD_SEP}`,
    range,
  ]);
  const records = outcome.stdout
    .split(RECORD_SEP)
    .map((record) => record.trim())
    .filter((record) => record !== "");
  return records.map((record) => {
    const [subjectRaw, bodyRaw] = record.split(FIELD_SEP);
    const subject = subjectRaw ?? "";
    const body = bodyRaw ?? "";
    const numberMatch = PR_NUMBER_RE.exec(subject) ?? PR_NUMBER_RE.exec(body);
    // `# Conflicts:` (+ os caminhos, prefixados por `#`) é o bloco que o
    // próprio `git merge` anexa ao corpo quando o merge teve conflito
    // resolvido manualmente — nunca um título de verdade. `#` é comentário
    // de mensagem de commit por convenção do git; ignorado aqui do mesmo
    // jeito.
    const bodyFirstLine = body
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line !== "" && !line.startsWith("#"));
    return { number: numberMatch?.[1] ?? null, title: bodyFirstLine ?? subject };
  });
}

// Grupo derivado do prefixo de conventional commit no TÍTULO — a única
// coisa disponível sem rede (sem `gh api`, não há milestone para agrupar
// por aqui; agrupar pelo tipo do título é o que "agrupe por título, sem
// inventar" pede).
const TYPE_SECTIONS: Record<string, string> = {
  feat: "Added",
  fix: "Fixed",
  perf: "Changed",
  refactor: "Changed",
  docs: "Docs",
  test: "Tests",
  chore: "Chore",
  ci: "CI",
};
const SECTION_ORDER = [
  "Added",
  "Fixed",
  "Changed",
  "Docs",
  "Tests",
  "Chore",
  "CI",
  "Other",
] as const;
const CONVENTIONAL_TYPE_RE = /^([a-z]+)(\([^)]*\))?!?:/;

function sectionFor(title: string): string {
  const type = CONVENTIONAL_TYPE_RE.exec(title)?.[1];
  if (type === undefined) return "Other";
  return TYPE_SECTIONS[type] ?? "Other";
}

export function buildChangelogSection(
  version: string,
  prs: readonly MergedPr[],
  dateIso: string,
): string {
  const groups = new Map<string, MergedPr[]>();
  for (const pr of prs) {
    const section = sectionFor(pr.title);
    groups.set(section, [...(groups.get(section) ?? []), pr]);
  }
  const lines: string[] = [`## [${version}] - ${dateIso}`, ""];
  for (const section of SECTION_ORDER) {
    const items = groups.get(section);
    if (items === undefined || items.length === 0) continue;
    lines.push(`### ${section}`, "");
    for (const item of items) {
      const prRef = item.number !== null ? ` (#${item.number})` : "";
      lines.push(`- ${item.title}${prRef}`);
    }
    lines.push("");
  }
  if (lines[lines.length - 1] === "") lines.pop();
  return `${lines.join("\n")}\n`;
}

const CHANGELOG_HEADER = "# Changelog\n";
const UNRELEASED_HEADING = "## [Unreleased]";
// Pega também as grafias que não são a exata (`## Unreleased`, `##[Unreleased]`,
// com data): ignoradas, ficariam abaixo da versão nova com os itens dentro.
const UNRELEASED_LIKE_RE = /^ {0,3}##(?!#).*unreleased/i;
const VERSION_HEADING_RE = /^ {0,3}##(?!#)/;
// Um espaço antes já não é o título que o resto do parser reconhece, e a linha
// passaria por continuação do item anterior.
const INDENTED_HEADING_RE = /^ {1,3}#{2,3}(?!#)/;
const BLOCK_OPEN_RE = /^([ \t]*)(`{3,}|~{3,}|<!--)/;
const LIST_ITEM_PREFIX_RE = /^[ \t]*([-+*]|\d{1,9}[.)])([ \t]+|$)/;

interface ChangelogGroup {
  readonly name: string;
  readonly items: readonly string[];
}

interface ClosedBlock {
  readonly start: number;
  readonly end: number;
  readonly indent: string;
  readonly marker: string;
  readonly info: string;
}

function markdownIndent(line: string, startColumn = 0): number {
  let column = startColumn;
  for (const char of line) {
    if (char === " ") column += 1;
    else if (char === "\t") column += 4 - (column % 4);
    else break;
  }
  return column;
}

function listContent(
  line: string,
  indent: number,
): { readonly indent: number; readonly firstLine: string } | undefined {
  const [prefix, marker, padding] = LIST_ITEM_PREFIX_RE.exec(line) ?? [];
  if (prefix === undefined || marker === undefined || padding === undefined) return undefined;
  const markerEnd = indent + marker.length;
  const content = markdownIndent(padding, markerEnd);
  const firstLine = line.slice(prefix.length);
  // Marcador sozinho ou com código indentado após mais de quatro espaços.
  if (firstLine === "" || content - markerEnd > 4) return { indent: markerEnd + 1, firstLine: "" };
  return { indent: content, firstLine };
}

/**
 * Distingue aberturas inválidas de blocos de várias linhas que fecham no
 * mesmo contêiner.
 * Uma linha em branco pode ficar no bloco mesmo sem o recuo do item.
 * Um título de versão na coluna 0 também continua visível depois de uma
 * abertura indentada fora de um item.
 */
function scanBlock(
  lines: readonly string[],
  start: number,
  openLine: string,
  itemIndent: number,
): ClosedBlock | { readonly invalidInfo: string } | undefined {
  const [prefix, indent = "", marker] = BLOCK_OPEN_RE.exec(openLine) ?? [];
  if (prefix === undefined || marker === undefined || markdownIndent(indent) > itemIndent + 3) {
    return undefined;
  }
  // A expressão consome a sequência inteira. Crase depois dela invalida só a cerca de crases.
  const info = openLine.slice(prefix.length);
  if (marker.startsWith("`") && info.includes("`")) return { invalidInfo: info.trim() };
  const closes = (line: string, index: number): boolean => {
    if (marker === "<!--") return line.includes("-->");
    const text = line.trim();
    return (
      index > start &&
      markdownIndent(line) <= itemIndent + 3 &&
      text.startsWith(marker) &&
      text === marker.charAt(0).repeat(text.length)
    );
  };
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (index > start && line.trim() !== "") {
      if (markdownIndent(line) < itemIndent || (indent !== "" && line.startsWith("## "))) {
        return undefined;
      }
    }
    if (closes(line, index)) {
      return index === start ? undefined : { start, end: index, indent, marker, info };
    }
  }
  return undefined;
}

/** Cópia de `lines` sem o que está em bloco de código ou comentário HTML: um
 * `## ` ali é exemplo, não título. No corpo de `[Unreleased]`, só um bloco
 * dentro de um item protege títulos indentados. */
function scanChangelog(
  lines: readonly string[],
  scope: "changelog" | "items" = "changelog",
): {
  readonly visible: readonly string[];
  readonly blocks: readonly ClosedBlock[];
  readonly invalidFences: ReadonlyMap<string, number>;
} {
  const visible: string[] = [];
  const blocks: ClosedBlock[] = [];
  const invalidFences = new Map<string, number>();
  const listIndents: number[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const indent = markdownIndent(line);
    if (line.trim() !== "") {
      while (indent < (listIndents.at(-1) ?? 0)) listIndents.pop();
    }
    const item = listContent(line, indent);
    if (item !== undefined) listIndents.push(item.indent);
    const itemIndent = listIndents.at(-1) ?? 0;
    const block =
      scope === "items" && itemIndent === 0
        ? undefined
        : scanBlock(lines, index, item?.firstLine ?? line, itemIndent);
    if (block === undefined || "invalidInfo" in block) {
      visible.push(line);
      if (block !== undefined) {
        const { invalidInfo } = block;
        invalidFences.set(invalidInfo, (invalidFences.get(invalidInfo) ?? 0) + 1);
      }
      index += 1;
    } else {
      blocks.push(block);
      visible.push(...Array.from({ length: block.end - index + 1 }, () => ""));
      index = block.end + 1;
    }
  }
  return { visible, blocks, invalidFences };
}

function unreleasedError(line: number, cause: string): Error {
  return new Error(`RELEASE_CHANGELOG_UNRELEASED_UNEXPECTED:linha ${String(line)}: ${cause}`);
}

/**
 * Lê o corpo de uma seção de versão: títulos `### <grupo>`, itens `- `/`* ` e
 * as linhas indentadas que os continuam. Qualquer outra linha lança — não há
 * grupo onde pô-la sem adivinhar. `firstLine` é o número, no arquivo, da
 * primeira linha do corpo.
 */
function parseGroups(
  body: readonly string[],
  firstLine: number,
  headings = body,
): readonly ChangelogGroup[] {
  const groups: { name: string; items: string[] }[] = [];
  let group: { name: string; items: string[] } | undefined;
  let item: string[] | undefined;
  const closeItem = (): void => {
    if (item !== undefined) group?.items.push(item.join("\n").trimEnd());
    item = undefined;
  };

  for (const [index, line] of body.entries()) {
    const heading = /^### +(.*\S)\s*$/.exec(line)?.[1];
    if (INDENTED_HEADING_RE.test(headings[index] ?? line)) {
      throw unreleasedError(firstLine + index, `título indentado ${JSON.stringify(line)}`);
    } else if (heading !== undefined) {
      closeItem();
      group = { name: heading, items: [] };
      groups.push(group);
    } else if (group !== undefined && /^[-*](?:[ \t]|$)/.test(line)) {
      closeItem();
      item = [line];
    } else if (item !== undefined && (line.trim() === "" || /^[ \t]/.test(line))) {
      item.push(line);
    } else if (line.trim() !== "") {
      throw unreleasedError(
        firstLine + index,
        `não sei em que grupo entra ${JSON.stringify(line)}; use "### <grupo>" e itens "- "`,
      );
    }
  }
  closeItem();
  return groups;
}

// Os grupos que o script gera saem na ordem de sempre; os que só a mão escreve
// (`### Security`, por exemplo) vêm depois, na ordem em que apareceram. Dentro
// de um grupo, a ordem é a das listas recebidas.
function renderSection(heading: string, groups: readonly ChangelogGroup[]): string {
  const known: readonly string[] = SECTION_ORDER;
  const names = [...new Set([...known, ...groups.map((group) => group.name)])];
  const blocks = names.flatMap((name) => {
    const items = groups.filter((group) => group.name === name).flatMap((group) => group.items);
    return items.length === 0 ? [] : [`### ${name}\n\n${items.join("\n")}\n`];
  });
  return [`${heading}\n`, ...blocks].join("\n");
}

interface SplitChangelog {
  /** Texto entre o cabeçalho e a primeira versão, quando há `[Unreleased]`. */
  readonly preamble: string;
  readonly unreleased: readonly ChangelogGroup[];
  /** As versões já publicadas, byte a byte. */
  readonly older: string;
}

function splitUnreleased(existing: string): SplitChangelog {
  const rest = existing.slice(CHANGELOG_HEADER.length).replace(/^\n+/, "");
  const lines = rest.split("\n");
  const { visible: headings } = scanChangelog(lines);
  const found = headings.flatMap((line, index) => (UNRELEASED_LIKE_RE.test(line) ? [index] : []));
  const at = found[0];
  if (at === undefined) return { preamble: "", unreleased: [], older: rest };

  // `rest` perdeu as linhas em branco do topo: a conta volta ao arquivo.
  const offset = existing.split("\n").length - lines.length + 1;
  const extra = found[1];
  if (extra !== undefined) throw unreleasedError(offset + extra, "segundo título Unreleased");
  if (lines[at]?.trimEnd() !== UNRELEASED_HEADING) {
    throw unreleasedError(offset + at, `o título precisa ser exatamente "${UNRELEASED_HEADING}"`);
  }
  if (headings.slice(0, at).some((line) => VERSION_HEADING_RE.test(line))) {
    throw unreleasedError(offset + at, "[Unreleased] está abaixo de uma versão");
  }

  const next = lines.findIndex((line, index) => index > at && line.startsWith("## "));
  const end = next === -1 ? lines.length : next;
  const body = lines.slice(at + 1, end);
  return {
    preamble: lines
      .slice(0, at)
      .map((line) => `${line}\n`)
      .join(""),
    unreleased: parseGroups(body, offset + at + 1, scanChangelog(body, "items").visible),
    older: lines.slice(end).join("\n"),
  };
}

// Item manual que cita a mesma PR de um item gerado fica: o texto é outro, e
// só quem corta a release sabe qual dos dois sobra.
function mergeUnreleased(section: string, unreleased: readonly ChangelogGroup[]): string {
  if (unreleased.every((group) => group.items.length === 0)) return section;
  const [heading = "", ...body] = section.split("\n");
  return renderSection(heading, [...unreleased, ...parseGroups(body, 2)]);
}

// O prettier decide o formato (uma lista com item de vários parágrafos pede
// linha em branco entre todos), e o pre-commit e o `format:check` cobram o
// dele. Roda na fase COMPUTE, só sobre a seção nova, pelo binário porque a
// API do prettier 3 é assíncrona. A config é a de `cwd`.
function formatSection(section: string, cwd: string): string {
  let manifest: string;
  try {
    manifest = createRequire(import.meta.url).resolve("prettier/package.json");
  } catch (cause) {
    throw new Error("RELEASE_CHANGELOG_FORMAT_FAILED:não foi possível localizar o prettier", {
      cause,
    });
  }

  const result = spawnSync(
    process.execPath,
    [join(dirname(manifest), "bin", "prettier.cjs"), "--stdin-filepath", join(cwd, "CHANGELOG.md")],
    { cwd, encoding: "utf8", input: section },
  );
  if (result.error !== undefined) {
    const reason =
      (result.error as NodeJS.ErrnoException).code === "ENOBUFS"
        ? "a saída do prettier excedeu o limite (ENOBUFS)"
        : `não foi possível executar o prettier: ${result.error.message}`;
    throw new Error(`RELEASE_CHANGELOG_FORMAT_FAILED:${reason}`, { cause: result.error });
  }
  if (result.signal !== null) {
    throw new Error(`RELEASE_CHANGELOG_FORMAT_FAILED:prettier terminou com sinal ${result.signal}`);
  }
  if (result.status !== 0) {
    const stderr = textoOuVazio(result.stderr).trim();
    const reason = stderr === "" ? "sem mensagem de erro" : stderr;
    throw new Error(
      `RELEASE_CHANGELOG_FORMAT_FAILED:prettier terminou com código ${String(result.status)}: ${reason}`,
    );
  }
  const stdout = textoOuVazio(result.stdout);
  if (stdout.trim() === "") {
    throw new Error("RELEASE_CHANGELOG_FORMAT_FAILED:prettier devolveu saída vazia");
  }
  return stdout;
}

function formatChangelogSection(section: string, cwd: string): string {
  const lines = section.split("\n");
  const { blocks, invalidFences } = scanChangelog(lines);
  for (const block of blocks) {
    if (block.marker === "<!--" && block.indent.includes("\t")) {
      // A mesma coluna com espaços evita que o prettier desloque o corpo do comentário.
      lines[block.start] = `${" ".repeat(markdownIndent(block.indent))}<!--${block.info}`;
    }
  }

  const formatted = formatSection(lines.join("\n"), cwd);
  if (blocks.some(({ marker, info }) => marker !== "<!--" && info.trim() !== "")) {
    // O prettier pode trocar o delimitador ou decodificar uma entidade na informação.
    const after = scanChangelog(formatted.split("\n")).invalidFences;
    if ([...after].some(([info, count]) => count > (invalidFences.get(info) ?? 0))) {
      throw new Error(
        "RELEASE_CHANGELOG_FORMAT_FAILED:prettier gerou uma abertura inválida de cerca de crases. Remova da informação após a abertura a crase ou a entidade que a representa.",
      );
    }
  }
  return formatted;
}

interface ChangelogUpdate {
  readonly changelog: string;
  /** A seção como foi escrita, já com os itens que estavam em `[Unreleased]`. */
  readonly section: string;
}

function updateChangelog(existing: string, section: string, cwd: string): ChangelogUpdate {
  if (existing !== "" && !existing.startsWith(CHANGELOG_HEADER)) {
    throw new Error(
      'RELEASE_CHANGELOG_HEADER_UNEXPECTED:CHANGELOG.md não começa exatamente por "# Changelog\\n"',
    );
  }
  const { preamble, unreleased, older } =
    existing === "" ? { preamble: "", unreleased: [], older: "" } : splitUnreleased(existing);
  const merged = formatChangelogSection(mergeUnreleased(section, unreleased), cwd);
  const tail = older === "" ? "" : `\n${older}`;
  return { changelog: `${CHANGELOG_HEADER}\n${preamble}${merged}${tail}`, section: merged };
}

/**
 * Insere `section` logo após o cabeçalho `# Changelog` — sempre a versão
 * mais recente no topo. `existing === ""` (arquivo ainda não existe) cria o
 * cabeçalho. Fora isso, `existing` precisa começar EXATAMENTE por
 * `# Changelog\n` — NUNCA descarta conteúdo: um `existing` não-vazio com
 * cabeçalho diferente (título com sufixo, badge, CRLF) lança
 * `RELEASE_CHANGELOG_HEADER_UNEXPECTED` em vez de devolver só o cabeçalho +
 * a seção nova. Achado do revisor na PR #546, rodada 1: o ramo antigo
 * jogava fora as ~250 entradas existentes sem log nem throw quando o
 * cabeçalho não batia byte a byte (fail-closed — CLAUDE.md invariante 2).
 * `runRelease` passa por aqui ANTES de escrever `package.json`/
 * `package-lock.json` — a recusa não deixa nada parcialmente alterado.
 *
 * Um `## [Unreleased]` no topo some: os itens dele entram em `section`, no
 * grupo de mesmo nome (#1227). O que não der para incorporar lança
 * `RELEASE_CHANGELOG_UNRELEASED_UNEXPECTED`. A seção sai no formato do
 * prettier, com a config do diretório corrente.
 */
export function insertChangelogSection(existing: string, section: string): string {
  return updateChangelog(existing, section, process.cwd()).changelog;
}

/** Bump imutável: nunca muta `lock` — devolve uma cópia nova. Só toca as
 * duas ocorrências do pacote raiz (`version` de topo e
 * `packages[""].version`); qualquer outra entrada de `packages` (as
 * dependências) fica intacta. */
export function bumpLockVersion(
  lock: Record<string, unknown>,
  version: string,
): Record<string, unknown> {
  const packages = lock["packages"];
  if (typeof packages !== "object" || packages === null) {
    return { ...lock, version };
  }
  const packagesRecord = packages as Record<string, unknown>;
  const rootPackage = packagesRecord[""];
  if (typeof rootPackage !== "object" || rootPackage === null) {
    return { ...lock, version, packages: packagesRecord };
  }
  return {
    ...lock,
    version,
    packages: {
      ...packagesRecord,
      "": { ...(rootPackage as Record<string, unknown>), version },
    },
  };
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

// Fase 1 (COMPUTE): validações + leituras + toda a construção de conteúdo
// novo — nada escreve em disco nem no git aqui, e `insertChangelogSection`
// pode lançar `RELEASE_CHANGELOG_HEADER_UNEXPECTED`,
// `RELEASE_CHANGELOG_UNRELEASED_UNEXPECTED` ou
// `RELEASE_CHANGELOG_FORMAT_FAILED`. Fase 2 (WRITE), logo
// abaixo em `runRelease`, só roda depois que a fase 1 inteira teve sucesso —
// é o que garante que uma recusa (qualquer uma, inclusive a do cabeçalho do
// CHANGELOG) nunca deixa `package.json`/`package-lock.json`/`CHANGELOG.md`
// parcialmente alterados (achado do revisor na PR #546, rodada 1).
interface ReleasePlan {
  readonly targetVersion: string;
  readonly currentVersion: string;
  readonly packageJson: Record<string, unknown>;
  readonly updatedLock: Record<string, unknown> | null;
  readonly updatedChangelog: string;
  readonly changelogSection: string;
}

function planRelease(cwd: string, arg: string | undefined, now: Date): ReleasePlan {
  if (!isTreeClean(cwd)) throw new Error("RELEASE_TREE_DIRTY:árvore de trabalho suja");

  const parsed = parseVersionArg(arg);

  const packageJsonPath = join(cwd, "package.json");
  const packageJson = readJson(packageJsonPath) as Record<string, unknown>;
  const currentVersion = packageJson["version"];
  if (typeof currentVersion !== "string") {
    throw new Error('RELEASE_PACKAGE_JSON_VERSION_MISSING:package.json sem "version" string');
  }
  const targetVersion = computeNextVersion(currentVersion, parsed);
  assertVersionIsGreater(currentVersion, targetVersion);

  validateReleaseBranch(currentBranch(cwd), targetVersion);

  const sinceTag = lastReleaseTag(cwd);
  const merges = mergesSince(cwd, sinceTag);
  const generatedSection = buildChangelogSection(targetVersion, merges, isoDate(now));

  const lockPath = join(cwd, "package-lock.json");
  const updatedLock = existsSync(lockPath)
    ? bumpLockVersion(readJson(lockPath) as Record<string, unknown>, targetVersion)
    : null;

  const changelogPath = join(cwd, "CHANGELOG.md");
  const existingChangelog = existsSync(changelogPath) ? readFileSync(changelogPath, "utf8") : "";
  const changelog = updateChangelog(existingChangelog, generatedSection, cwd);

  return {
    targetVersion,
    currentVersion,
    packageJson,
    updatedLock,
    updatedChangelog: changelog.changelog,
    changelogSection: changelog.section,
  };
}

export function runRelease(options: RunReleaseOptions): RunReleaseResult {
  const { cwd } = options;
  const plan = planRelease(cwd, options.arg, options.now ?? new Date());

  writeJson(join(cwd, "package.json"), { ...plan.packageJson, version: plan.targetVersion });

  const touchedPaths = ["package.json", "CHANGELOG.md"];
  if (plan.updatedLock !== null) {
    writeJson(join(cwd, "package-lock.json"), plan.updatedLock);
    touchedPaths.push("package-lock.json");
  }
  writeFileSync(join(cwd, "CHANGELOG.md"), plan.updatedChangelog);

  const addOutcome = runGit(cwd, ["add", ...touchedPaths]);
  if (addOutcome.status !== 0) throw new Error(`RELEASE_GIT_ADD_FAILED:${addOutcome.stderr}`);

  const commitOutcome = runGit(cwd, ["commit", "-m", `chore(release): v${plan.targetVersion}`]);
  if (commitOutcome.status !== 0) {
    throw new Error(`RELEASE_COMMIT_FAILED:${commitOutcome.stderr}`);
  }

  return {
    version: plan.targetVersion,
    previousVersion: plan.currentVersion,
    changelogSection: plan.changelogSection,
  };
}

function main(): void {
  const arg = process.argv[2];
  try {
    const result = runRelease({ cwd: process.cwd(), arg });
    process.stdout.write(`release: v${result.previousVersion} -> v${result.version}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`release: ${message}\n`);
    process.exit(1);
  }
}

// Só roda `main()` quando este arquivo é o entry point (`tsx
// scripts/release.ts`, via `npm run release`) — nunca quando um teste
// importa as funções puras diretamente (mesmo idioma de
// `scripts/provenance/check-ancestry.ts`).
function ehEntryPoint(): boolean {
  const invocado = process.argv[1];
  if (invocado === undefined) return false;
  return import.meta.url === pathToFileURL(resolve(invocado)).href;
}

if (ehEntryPoint()) {
  main();
}
