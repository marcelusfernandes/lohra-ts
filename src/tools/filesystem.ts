import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, sep } from "node:path";

import { findProjectRoot } from "../context/discovery.js";
import { realOrResolved } from "../skills/store.js";
import { toolError, toolResult } from "./envelope.js";
import type { ToolArguments, ToolKwargs } from "./types.js";

const MAX_READ_CODE_POINTS = 100_000;

// Chat reads use the session project root. Standalone callers default to
// the process project. Outside files carry the additive `untrusted` flag.
// Issue #642: `root` agora é parâmetro opcional — quem tem a raiz da
// SESSÃO (`SkillTool`, via `options.projectRoot`) passa a dela; sem
// argumento, o default continua sendo a raiz do processo, comportamento
// idêntico ao de antes. Caminho e raiz são medidos com `realOrResolved`
// (mesma régua tolerante a ENOENT de `src/skills/store.ts`), que segue
// symlink — `resolve()` sozinho não seguia, então um symlink DENTRO do
// projeto apontando para fora era lido como confiável, e um symlink FORA
// apontando para dentro virava `untrusted` por engano.
//
// Issue #670: `realOrResolved` devolve `null` quando o caminho real não
// pode ser estabelecido (ex.: `ELOOP` de um ciclo de symlinks) — fail
// CLOSED aqui, nunca "dentro" por padrão.
export function isUntrustedPath(
  renderedPath: string,
  root: string = findProjectRoot(process.cwd()),
): boolean {
  const resolvedPath = realOrResolved(renderedPath);
  const resolvedRoot = realOrResolved(root);
  if (resolvedPath === null || resolvedRoot === null) return true;
  const relativePath = relative(resolvedRoot, resolvedPath);
  const withinRoot =
    relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
  return !withinRoot;
}

function errorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error ? String(error.code) : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function renderArgument(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  return JSON.stringify(value);
}

// Keep the supplied spelling in tool envelopes. Prefix rather than normalize:
// the filesystem must still interpret symlinks, parent segments and trailing slashes.
function filePath(path: string, cwd: unknown): string {
  if (typeof cwd !== "string" || isAbsolute(path) || cwd === process.cwd()) return path;
  return `${cwd}${sep}${path}`;
}

export function readFileTool(args: ToolArguments, kwargs?: ToolKwargs): string {
  const path = args.path;
  if (!path) return toolError("missing required argument 'path'");
  const renderedPath = renderArgument(path);
  const cwd = kwargs?.fileCwd;
  const target = filePath(renderedPath, cwd);
  let content: string;
  let untrusted: boolean;
  try {
    const bytes = readFileSync(target);
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    // Check the actual read target even when a relative path contains link/..
    untrusted =
      typeof cwd === "string"
        ? isUntrustedPath(realpathSync.native(target), findProjectRoot(cwd))
        : isUntrustedPath(target);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return toolError(`file not found: ${renderedPath}`);
    if (code === "EISDIR") return toolError(`path is a directory: ${renderedPath}`);
    if (error instanceof TypeError && /encoded data/iu.test(error.message)) {
      return toolError(`file is not valid UTF-8 text: ${renderedPath}`);
    }
    return toolError(`could not read ${renderedPath}: ${errorMessage(error)}`);
  }
  // Preserve read_file's decoded text and truncation boundary. Report exactly one
  // removed signature so byte-sensitive callers can distinguish an added or lost BOM.
  const bom = content.startsWith("\uFEFF");
  const codePoints = Array.from(bom ? content.slice(1) : content);
  const truncated = codePoints.length > MAX_READ_CODE_POINTS;
  return toolResult(codePoints.slice(0, MAX_READ_CODE_POINTS).join(""), {
    truncated,
    path: renderedPath,
    ...(bom ? { utf8_bom: true } : {}),
    ...(untrusted ? { untrusted: true } : {}),
  });
}

export function writeFileTool(args: ToolArguments, kwargs?: ToolKwargs): string {
  const path = args.path;
  const content = args.content;
  if (!path) return toolError("missing required argument 'path'");
  if (content === undefined || content === null) {
    return toolError("missing required argument 'content'");
  }
  if (typeof content !== "string") return toolError("'content' must be a string");
  const renderedPath = renderArgument(path);
  try {
    const target = filePath(renderedPath, kwargs?.fileCwd);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  } catch (error) {
    return toolError(`could not write ${renderedPath}: ${errorMessage(error)}`);
  }
  return toolResult(undefined, {
    bytes_written: Buffer.byteLength(content, "utf8"),
    path: renderedPath,
  });
}
