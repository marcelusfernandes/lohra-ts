// Issue #464 (M11-S6, épico #458): the operator's on-disk workflow template
// library — one JSON spec per `<home>/workflows/<ref>.json`, `ref` = the
// filename without its `.json` extension. Ties BOTH a nested
// `{type: "workflow", ref}` node (`schema.ts`'s `validateNestedRefs`,
// `engine.ts`'s `runNested`) and the `workflow_templates` tool to the SAME
// directory. Before this issue neither had a loader wired in production
// (`chat.ts`/`dashboard.ts` never passed one), and `workflow_templates` was
// a `failSafe` stub (`builtins.ts:34`).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { toolError, toolResult } from "../tools/envelope.js";
import type { ToolArguments, ToolHandler } from "../tools/types.js";
import type { WorkflowLoader } from "./engine-contract.js";
import {
  EMPTY_TEMPLATE_STATS,
  type TemplateRevision,
  type TemplateScoreboard,
  type TemplateStats,
} from "./template-stats.js";
import { validateSpec } from "./schema.js";
import { templateHash } from "./template-run.js";
import { isValidationError } from "./types.js";

/** The operator's template library, a directory name relative to `home` —
 * the same root `workflow_tiers.json`/`workflow_policy.json` are already
 * read from (`service.ts:420-423`). */
export const OPERATOR_TEMPLATES_DIR = "workflows";

/** Fail-closed `ref` shape: lowercase letters/digits/`_`/`-`, 1-64 chars,
 * starting alphanumeric. No path separator, no `..` — a `ref` can never
 * escape `OPERATOR_TEMPLATES_DIR`. */
export const TEMPLATE_REF = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Named, fail-closed error for a `ref` this loader refuses or a file it
 * cannot trust — cites the `ref` and, in `cause`, the underlying failure
 * (same shape as `TiersError`, `tiers.ts`, #234). `validateNestedRefs`
 * (`schema.ts:766-800`) catches this at launch; `runNested`'s backstop
 * (`engine.ts:832-848`) does the same at execution time. */
export class TemplateError extends Error {
  readonly ref: string;

  constructor(ref: string, reason: string, cause?: unknown) {
    super(`template '${ref}' ${reason}`, { cause });
    this.name = "TemplateError";
    this.ref = ref;
  }
}

function templatePath(home: string, ref: string): string {
  return join(home, OPERATOR_TEMPLATES_DIR, `${ref}.json`);
}

/** Same distinction `tiers.ts:40-46` makes: absent vs unreadable. */
function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

/** Reads and parses one template file — `templateLoader`/`listTemplates`
 * share the same fail-closed reason for the same broken file. */
function readTemplateFile(path: string, ref: string): unknown {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    throw new TemplateError(
      ref,
      isEnoent(error) ? `not found at ${path}` : `at ${path} could not be read`,
      error,
    );
  }
  try {
    return JSON.parse(content) as unknown;
  } catch (error) {
    throw new TemplateError(ref, `at ${path} is not valid JSON`, error);
  }
}

/** Synchronous `WorkflowLoader` reading `<home>/workflows/<ref>.json` — the
 * loader `chat.ts`/`dashboard.ts` wire into `WorkflowService`, reused by
 * `workflowTemplatesHandler` (below) for `{name}`. A `ref` outside
 * `TEMPLATE_REF`'s shape is refused before touching the filesystem. */
export function templateLoader(home: string): WorkflowLoader {
  return (ref: string): unknown => {
    if (!TEMPLATE_REF.test(ref)) {
      throw new TemplateError(ref, "has an invalid ref format (expected [a-z0-9][a-z0-9_-]{0,63})");
    }
    return readTemplateFile(templatePath(home, ref), ref);
  };
}

/** `meta.origin.by` of a template the agent saved (`workflow_save`,
 * `template-save.ts`, #970); anything else is the operator's own file. */
export const AGENT_ORIGIN = "agent";

export type TemplateOrigin = "agent" | "operator";

export interface TemplateListing {
  readonly ref: string;
  readonly name?: string;
  readonly nodes?: number;
  readonly origin?: TemplateOrigin;
  readonly description?: string;
  /** #973: the template's scoreboard — present whenever the caller passes
   * stats (the tool and the CLI always do); `runs: 0` if never run. */
  readonly stats?: TemplateStats;
  readonly revisions?: readonly TemplateRevision[];
  readonly error?: string;
}

/** #970: who wrote a template and what it is for, from its own `meta`. */
export function templateOrigin(meta: Readonly<Record<string, unknown>>): TemplateOrigin {
  const origin = meta.origin;
  return origin !== null &&
    typeof origin === "object" &&
    (origin as Readonly<Record<string, unknown>>).by === AGENT_ORIGIN
    ? "agent"
    : "operator";
}

/** Directory listing of every `.json` under `<home>/workflows/` — fail-closed
 * per entry: a broken file never drops silently, it surfaces as
 * `{ref, error}`. An absent directory is a legitimate empty library, not an
 * error (mirrors `readTiers`'s `ENOENT` → `{}`, #234). */
export function listTemplates(
  home: string,
  stats?: ReadonlyMap<string, TemplateStats>,
  revisions?: TemplateScoreboard["revisions"],
): readonly TemplateListing[] {
  const dir = join(home, OPERATOR_TEMPLATES_DIR);
  if (!existsSync(dir)) return Object.freeze([]);
  const entries: TemplateListing[] = [];
  for (const fileName of readdirSync(dir).sort()) {
    if (!fileName.endsWith(".json")) continue;
    const ref = basename(fileName, ".json");
    // Fail-closed like `templateLoader`: a filename whose stem is not a
    // valid `ref` could never be resolved through a nested node either.
    if (!TEMPLATE_REF.test(ref)) {
      entries.push({ ref, error: "filename is not a valid ref ([a-z0-9][a-z0-9_-]{0,63})" });
      continue;
    }
    try {
      const raw = readTemplateFile(join(dir, fileName), ref);
      const spec = validateSpec(raw);
      if (isValidationError(spec)) {
        entries.push({ ref, error: spec.message });
        continue;
      }
      const description = spec.meta.description;
      entries.push({
        ref,
        name: spec.name,
        nodes: spec.nodes.length,
        origin: templateOrigin(spec.meta),
        ...(typeof description === "string" && description !== "" ? { description } : {}),
        ...(stats === undefined ? {} : { stats: stats.get(ref) ?? EMPTY_TEMPLATE_STATS }),
        ...(revisions === undefined ? {} : { revisions: revisions.get(ref) ?? [] }),
      });
    } catch (error) {
      entries.push({ ref, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return Object.freeze(entries);
}

/** `workflow_templates` tool: no `name` lists (`listTemplates`); `name`
 * loads and VALIDATES that one template first — invalid cites the issues
 * instead of ever returning a broken file. Issue #484: the envelope's own
 * `spec` is still the file's raw JSON, not the normalized `WorkflowSpec`
 * `validateSpec` returns — `WorkflowSpec` is an internal class (`nodes` as
 * `Node` instances, `fields` nested one level down) the caller (typically
 * the model, adapting a template to resubmit as `run_workflow`'s own
 * `spec`) could never pass back as-is; `raw` is the one shape that
 * round-trips. Validation still runs, and still refuses before either
 * shape ever leaves this function — "validated" describes the CHECK, not
 * the shape returned. */
export function workflowTemplatesHandler(
  home: string,
  stats?: () => TemplateScoreboard,
): ToolHandler {
  return (args: ToolArguments): string => {
    const name = args.name;
    // Dogfood of #969: a strict-schema caller (Codex `strict: true`) fills
    // every optional field, so "list" arrives as `name: ""` — the same
    // `""`-as-absence idiom `workflow_audit`/`workflow_notices` follow (#390).
    // Before this, such a caller could never list the library at all.
    if (name === undefined || name === null || (typeof name === "string" && name.trim() === "")) {
      // #973: a scoreboard that cannot be read never hides the library —
      // the listing still answers, and says why the stats are missing.
      let scoreboard: TemplateScoreboard | undefined;
      let statsError: string | undefined;
      try {
        scoreboard = stats?.();
      } catch (error) {
        statsError = error instanceof Error ? error.message : String(error);
      }
      return toolResult(undefined, {
        templates: listTemplates(home, scoreboard?.byRef, scoreboard?.revisions),
        ...(scoreboard?.truncated === true ? { stats_truncated: true } : {}),
        ...(statsError === undefined ? {} : { stats_error: statsError }),
      });
    }
    if (typeof name !== "string") return toolError("'name' must be a string (a template ref)");
    let raw: unknown;
    try {
      raw = templateLoader(home)(name);
    } catch (error) {
      return toolError(error instanceof Error ? error.message : String(error));
    }
    const spec = validateSpec(raw);
    if (isValidationError(spec)) return toolError(`invalid template '${name}': ${spec.message}`);
    return toolResult(undefined, { ref: name, hash: templateHash(raw), spec: raw });
  };
}

export function readTemplateLibrary(
  _home: string,
  _stats: () => TemplateScoreboard,
  _options: { readonly limit: number },
): { readonly templates: readonly TemplateListing[]; readonly library_truncated?: true } {
  throw new Error("not implemented: readTemplateLibrary");
}
