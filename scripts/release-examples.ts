import { createRequire } from "node:module";

const BLOCK_OPEN_RE = /^([ \t]*)(`{3,}|~{3,}|<!--)/;
const LIST_ITEM_PREFIX_RE = /^[ \t]*([-+*]|\d{1,9}[.)])([ \t]+|$)/;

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
export function scanChangelog(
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

interface MarkdownNode {
  readonly type: string;
  readonly children?: readonly MarkdownNode[];
  readonly position?: {
    readonly start: { readonly line: number };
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

function readMarkdown(source: string): MarkdownNode {
  try {
    const { parsers } = createRequire(import.meta.url)(
      "prettier/plugins/markdown",
    ) as MarkdownPlugin;
    return parsers.markdown.parse(source, {});
  } catch (cause) {
    throw new Error(
      "RELEASE_CHANGELOG_FORMAT_FAILED:não foi possível conferir os exemplos com o leitor Markdown do prettier",
      { cause },
    );
  }
}

interface Example {
  readonly line: number;
  readonly value: string;
  readonly lang: string | null;
  readonly meta: string | null;
}

function locateExamples(
  root: MarkdownNode,
  blocks: readonly ClosedBlock[],
): ReadonlyMap<string, Example> {
  const byLine = new Map(blocks.map((block) => [block.start + 1, block]));
  const examples = new Map<string, Example>();

  function visit(nodes: readonly MarkdownNode[], parent: string): void {
    // Marcadores diferentes podem dividir a mesma sequência de itens em várias
    // listas. O prettier pode juntá-las sem mudar a posição do exemplo no item.
    const siblings = nodes.flatMap((node) =>
      node.type === "list" ? (node.children ?? []) : [node],
    );
    for (const [index, node] of siblings.entries()) {
      const address = `${parent}/${String(index)}:${node.type}`;
      const line = node.position?.start.line ?? 0;
      const block = byLine.get(line);
      const type = block?.marker === "<!--" ? "html" : "code";
      if (
        block !== undefined &&
        node.type === type &&
        node.position?.end.line === block.end + 1 &&
        node.value !== undefined
      ) {
        // O nó HTML pode incluir espaço depois do comentário. Compare só o
        // comentário, com quebras e espaços internos preservados pelo leitor.
        const value =
          type === "html"
            ? node.value.slice(node.value.indexOf("<!--"), node.value.indexOf("-->") + 3)
            : node.value;
        examples.set(address, { line, value, lang: node.lang ?? null, meta: node.meta ?? null });
      }
      if (node.children !== undefined) visit(node.children, address);
    }
  }

  visit(root.children ?? [], "");
  return examples;
}

function assertExamplesPreserved(
  source: string,
  formatted: string,
  original: readonly ClosedBlock[],
  result: readonly ClosedBlock[],
): void {
  const expected = locateExamples(readMarkdown(source), original);
  if (expected.size !== original.length) {
    throw new Error(
      "RELEASE_CHANGELOG_FORMAT_FAILED:não foi possível confirmar a estrutura dos exemplos antes da formatação",
    );
  }

  const actual = locateExamples(readMarkdown(formatted), result);
  for (const [address, example] of expected) {
    const next = actual.get(address);
    const where = `do exemplo na linha ${String(example.line)} da seção preparada`;
    if (next === undefined || next.lang !== example.lang || next.meta !== example.meta) {
      throw new Error(`RELEASE_CHANGELOG_FORMAT_FAILED:prettier alterou a estrutura ${where}`);
    }
    if (next.value !== example.value) {
      throw new Error(
        `RELEASE_CHANGELOG_FORMAT_FAILED:prettier alterou o conteúdo literal ${where}`,
      );
    }
  }
}

export function formatChangelogExamples(
  section: string,
  format: (input: string) => string,
): string {
  const lines = section.split("\n");
  const { blocks, invalidFences } = scanChangelog(lines);
  for (const block of blocks) {
    if (block.marker === "<!--" && block.indent.includes("\t")) {
      // A mesma coluna com espaços evita que o prettier desloque o corpo do comentário.
      lines[block.start] = `${" ".repeat(markdownIndent(block.indent))}<!--${block.info}`;
    }
  }

  const input = lines.join("\n");
  const formatted = format(input);
  if (blocks.length === 0) return formatted;

  const after = scanChangelog(formatted.split("\n"));
  // O prettier pode trocar o delimitador ou decodificar uma entidade na informação.
  if ([...after.invalidFences].some(([info, count]) => count > (invalidFences.get(info) ?? 0))) {
    throw new Error(
      "RELEASE_CHANGELOG_FORMAT_FAILED:prettier gerou uma abertura inválida de cerca de crases. Remova da informação após a abertura a crase ou a entidade que a representa.",
    );
  }
  assertExamplesPreserved(input, formatted, blocks, after.blocks);
  return formatted;
}
