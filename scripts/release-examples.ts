import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export function locatePrettier(): string {
  try {
    return require.resolve("prettier/package.json");
  } catch (cause) {
    throw new Error("RELEASE_CHANGELOG_FORMAT_FAILED:não foi possível localizar o prettier", {
      cause,
    });
  }
}

interface MarkdownNode {
  readonly type: string;
  readonly children?: readonly MarkdownNode[];
  readonly position?: {
    readonly start: { readonly line: number; readonly column: number };
    readonly end: { readonly line: number };
  };
  readonly value?: string;
  readonly lang?: string | null;
  readonly meta?: string | null;
}

interface MarkdownPlugin {
  readonly parsers: {
    readonly markdown: { parse(source: string, options: object): MarkdownNode };
  };
}

function readMarkdown(lines: readonly string[]): MarkdownNode {
  try {
    const { parsers } = require("prettier/plugins/markdown") as MarkdownPlugin;
    return parsers.markdown.parse(lines.join("\n"), {});
  } catch (cause) {
    throw new Error(
      "RELEASE_CHANGELOG_FORMAT_FAILED:não foi possível conferir os exemplos com o leitor Markdown do prettier",
      { cause },
    );
  }
}

const FENCE_OPEN_RE = /^(`{3,}|~{3,})/;
const FENCE_CLOSE_RE = /^[ \t]*(?:>[ \t]*)*(`{3,}|~{3,})[ \t]*\r?$/;

interface Example {
  readonly start: number;
  readonly end: number;
  readonly inItem: boolean;
  readonly closed: boolean;
  readonly kind: "code" | "comment";
  readonly value: string;
  readonly lang: string | null;
  readonly meta: string | null;
}

function closedFence(marker: string, lastLine: string, innerLines: number, value: string): boolean {
  const closing = FENCE_CLOSE_RE.exec(lastLine)?.[1];
  if (closing === undefined || !closing.startsWith(marker)) return false;
  // Um nó de código também pode terminar sem fechamento. Nesse caso a última
  // linha pertence ao valor, mesmo que pareça um delimitador no texto bruto.
  const valueLines = value.split("\n").length;
  return innerLines === valueLines || (innerLines === 0 && value === "");
}

function exampleFromNode(
  node: MarkdownNode,
  lines: readonly string[],
  inItem: boolean,
): Example | undefined {
  const { position, value } = node;
  if (position === undefined || value === undefined) return undefined;
  const start = position.start.line - 1;
  const end = position.end.line - 1;
  const opening = lines[start]?.slice(position.start.column - 1) ?? "";
  const marker = FENCE_OPEN_RE.exec(opening)?.[1];
  if (node.type === "code" && marker !== undefined) {
    return {
      start,
      end,
      inItem,
      kind: "code",
      closed: closedFence(marker, lines[end] ?? "", end - start - 1, value),
      value,
      lang: node.lang ?? null,
      meta: node.meta ?? null,
    };
  }
  if (node.type === "html" && /^[ \t]*<!--/.test(opening)) {
    const close = value.indexOf("-->");
    if (close !== -1) {
      const comment = value.slice(value.indexOf("<!--"), close + 3);
      const last = start + comment.split("\n").length - 1;
      return {
        start,
        end: last,
        inItem,
        closed: true,
        kind: "comment",
        value: comment,
        lang: null,
        meta: null,
      };
    }
  }
  return undefined;
}

function locateExamples(lines: readonly string[]): ReadonlyMap<string, Example> {
  const root = readMarkdown(lines);
  const examples = new Map<string, Example>();

  function visit(nodes: readonly MarkdownNode[], parent: string, inItem: boolean): void {
    // A troca de marcadores pode dividir ou juntar listas adjacentes. A
    // identidade dos itens e os demais contêineres continuam na árvore.
    const siblings = nodes.flatMap((node) =>
      node.type === "list" ? (node.children ?? []) : [node],
    );
    for (const [index, node] of siblings.entries()) {
      const address = `${parent}/${String(index)}:${node.type}`;
      const insideItem = inItem || node.type === "listItem";
      const example = exampleFromNode(node, lines, insideItem);
      if (example !== undefined) examples.set(address, example);
      if (node.children !== undefined) visit(node.children, address, insideItem);
    }
  }

  visit(root.children ?? [], "", false);
  return examples;
}

/** Só exemplos fechados são invisíveis à validação dos títulos do changelog. */
export function changelogHeadingLines(
  lines: readonly string[],
  scope: "changelog" | "items",
): readonly string[] {
  const visible = [...lines];
  for (const { start, end, inItem, closed } of locateExamples(lines).values()) {
    // A abertura de um comentário inline pode vir depois de um título real.
    if (closed && (scope === "changelog" || inItem)) visible.fill("", start + 1, end + 1);
  }
  return visible;
}

function assertExamplesPreserved(
  expected: ReadonlyMap<string, Example>,
  actual: ReadonlyMap<string, Example>,
): void {
  for (const [address, example] of expected) {
    const next = actual.get(address);
    const where = `do exemplo na linha ${String(example.start + 1)} da seção preparada`;
    if (
      next === undefined ||
      (example.closed && !next.closed) ||
      next.kind !== example.kind ||
      next.lang !== example.lang ||
      next.meta !== example.meta
    ) {
      const info = `${example.lang ?? ""} ${example.meta ?? ""}`;
      const advice = info.includes("`")
        ? ". Remova da informação após a abertura a crase ou a entidade que a representa"
        : "";
      throw new Error(
        `RELEASE_CHANGELOG_FORMAT_FAILED:prettier alterou a estrutura ${where}${advice}`,
      );
    }
    if (next.value !== example.value) {
      throw new Error(
        `RELEASE_CHANGELOG_FORMAT_FAILED:prettier alterou o conteúdo literal ${where}`,
      );
    }
  }
}

function expandTabs(indent: string): string {
  let column = 0;
  for (const char of indent) column += char === "\t" ? 4 - (column % 4) : 1;
  return " ".repeat(column);
}

export function formatChangelogExamples(
  section: string,
  format: (input: string) => string,
): string {
  const lines = section.split("\n");
  const expected = locateExamples(lines);
  for (const { start, kind } of expected.values()) {
    const line = lines[start];
    if (kind !== "comment" || line === undefined) continue;
    // A mesma coluna com espaços evita que o prettier desloque o corpo do comentário.
    lines[start] = line.replace(/^[ \t]+(?=<!--)/, expandTabs);
  }

  const formatted = format(lines.join("\n"));
  if (expected.size > 0) assertExamplesPreserved(expected, locateExamples(formatted.split("\n")));
  return formatted;
}
