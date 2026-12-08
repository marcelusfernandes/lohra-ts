// Issue #464 (M11-S6, épico #458): the operator's on-disk workflow template
// library — one JSON spec per `<home>/workflows/<ref>.json`, `ref` = the
// filename without its `.json` extension. Ties BOTH a nested
// `{type: "workflow", ref}` node (`schema.ts`'s `validateNestedRefs`,
// `engine.ts`'s `runNested`) and the `workflow_templates` tool to the SAME
// directory. Before this issue neither had a loader wired in production
// (`chat.ts`/`dashboard.ts` never passed one), and `workflow_templates` was
// a `failSafe` stub (`builtins.ts:34`).
import { opendirSync, readdirSync, readFileSync as readLocalFile } from "node:fs";
import { basename, join } from "node:path";

import { readLearnFile as readBoundedFile } from "../learn/bounded.js";
import { toolError, toolResult } from "../tools/envelope.js";
import type { ToolArguments, ToolHandler } from "../tools/types.js";
import type { WorkflowLoader } from "./engine-contract.js";
import {
  EMPTY_TEMPLATE_STATS,
  type TemplateRevision,
  type TemplateScoreboard,
  type TemplateStats,
} from "./template-stats.js";
import {
  recommendRevision,
  type Revision,
  type Recommendation,
} from "./template-recommendation.js";
import { validateNestedRefs, validateSpec } from "./schema.js";
import { templateHash } from "./template-run.js";
import { isValidationError, type WorkflowSpec } from "./types.js";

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
function readTemplateFile(
  path: string,
  ref: string,
  readFileSync: (path: string, encoding: "utf8") => string,
): unknown {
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
export function templateLoader(home: string, bounded = false): WorkflowLoader {
  // Hint reads use the saved-template size limit. Preserve the BOM so
  // JSON.parse rejects exactly what the manual launch reader rejects.
  const read = bounded
    ? (path: string) => readBoundedFile(path, 256_000, { preserveBom: true })
    : readLocalFile;
  return (ref: string): unknown => {
    if (!TEMPLATE_REF.test(ref)) {
      throw new TemplateError(ref, "has an invalid ref format (expected [a-z0-9][a-z0-9_-]{0,63})");
    }
    return readTemplateFile(templatePath(home, ref), ref, read);
  };
}

/** `meta.origin.by` of a template the agent saved (`workflow_save`,
 * `template-save.ts`, #970); anything else is the operator's own file. */
export const AGENT_ORIGIN = "agent";

export type TemplateOrigin = "agent" | "operator";

export interface TemplateListing extends Partial<Recommendation> {
  readonly hash?: string;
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

interface Library {
  readonly templates: readonly TemplateListing[];
  readonly stats_truncated?: true;
  readonly library_truncated?: true;
  readonly stats_error?: string;
}

interface Loaded extends Revision {
  readonly raw: unknown;
  readonly spec: WorkflowSpec;
}

function directory(home: string, limit?: number) {
  const dir = join(home, OPERATOR_TEMPLATES_DIR);
  let names: string[] = [];
  let truncated = false;
  try {
    if (limit === undefined) names = readdirSync(dir);
    else {
      if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("invalid template limit");
      // The session hint must not scan the entire library. Count even
      // unrelated files against its work budget, plus one lookahead.
      const handle = opendirSync(dir);
      try {
        for (let i = 0; i < limit; i++) {
          const entry = handle.readSync();
          if (!entry) break;
          names.push(entry.name);
        }
        truncated = handle.readSync() !== null;
      } finally {
        handle.closeSync();
      }
    }
  } catch (error) {
    if (!isEnoent(error)) throw error;
  }
  return {
    refs: names
      .sort()
      .filter((name) => name.endsWith(".json"))
      .map((name) => basename(name, ".json")),
    truncated,
  };
}

/** Cache both successful and broken reads for this query only. A ref used
 * as a parent and as a listing entry must denote one file in the reply. */
function revisionReader(home: string, limit?: number) {
  const load = templateLoader(home, limit !== undefined);
  const cache = new Map<string, Loaded | Error>();
  function get(ref: string): Loaded {
    const known = cache.get(ref);
    if (known instanceof Error) throw known;
    if (known) return known;
    // Even a tree of nested workflow references shares the same read budget.
    if (limit !== undefined && cache.size >= limit * 17)
      throw new Error("template read limit reached");
    try {
      const raw = load(ref);
      const spec = validateSpec(raw);
      if (isValidationError(spec)) throw new Error(`invalid template '${ref}': ${spec.message}`);
      const file = { ref, raw, hash: templateHash(raw), spec, meta: spec.meta };
      cache.set(ref, file);
      return file;
    } catch (error) {
      const fault = error instanceof Error ? error : new Error(String(error));
      cache.set(ref, fault);
      throw fault;
    }
  }
  function checked(ref: string): Loaded {
    const file = get(ref);
    const invalid = validateNestedRefs(file.spec, (nested) => get(nested).raw);
    if (invalid) throw new Error(invalid.message);
    return file;
  }
  // A session hint must not advertise a current revision with an
  // unresolvable nested dependency. Manual inspection remains available.
  return { get: limit === undefined ? get : checked, ancestor: checked };
}

function describeFile(file: Loaded): TemplateListing {
  const { ref, spec } = file;
  const description = spec.meta.description;
  return {
    ref,
    name: spec.name,
    nodes: spec.nodes.length,
    origin: templateOrigin(spec.meta),
    ...(typeof description === "string" && description !== "" ? { description } : {}),
  };
}

/** Retain each failed file in both manual and session listings. */
function collectEntries(
  refs: readonly string[],
  describe: (ref: string) => TemplateListing,
): readonly TemplateListing[] {
  const entries: TemplateListing[] = [];
  for (const ref of refs) {
    try {
      entries.push(describe(ref));
    } catch (error) {
      entries.push({ ref, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return Object.freeze(entries);
}

function query(
  home: string,
  stats?: () => TemplateScoreboard,
  options: { readonly name?: string; readonly limit?: number } = {},
): Library {
  const files = revisionReader(home, options.limit);
  const { refs, truncated } =
    options.name === undefined
      ? directory(home, options.limit)
      : { refs: [options.name], truncated: false };
  const entries = collectEntries(refs, (ref) => {
    const file = files.get(ref);
    if (options.name !== undefined) return { ref, hash: file.hash, spec: file.raw };
    return { ...describeFile(file), hash: file.hash };
  });
  const library = {
    templates: entries,
    ...(truncated ? { library_truncated: true as const } : {}),
  };
  if (!stats || !entries.some((entry) => !entry.error)) return library;
  try {
    const board = stats();
    const decisions = new Map<string, Recommendation["lifecycle"]>();
    const read = ({ ref, hash, meta }: Revision) => {
      const known = decisions.get(ref);
      if (known) return known;
      const value = board.lifecycle(ref, hash, meta);
      decisions.set(ref, value);
      return value;
    };
    const templates = board.snapshot(() =>
      entries.map((entry) => {
        if (entry.error !== undefined) return entry;
        const ref = entry.ref;
        return {
          ...entry,
          stats: board.byRef.get(ref) ?? EMPTY_TEMPLATE_STATS,
          revisions: board.revisions.get(ref) ?? [],
          ...(board.truncated ? {} : recommendRevision(files.get(ref), files.ancestor, read)),
        };
      }),
    );
    return { ...library, templates, ...(board.truncated ? { stats_truncated: true } : {}) };
  } catch (error) {
    // No partial decisions escape a failed read, including a failure on
    // the last candidate. The library and named raw spec remain usable.
    return { ...library, stats_error: error instanceof Error ? error.message : String(error) };
  }
}

export function readTemplateLibrary(
  home: string,
  stats: () => TemplateScoreboard,
  options?: { readonly limit: number },
): Library {
  return query(home, stats, options);
}

/** Legacy plain listing for callers without a live state database. */
export function listTemplates(
  home: string,
  stats?: ReadonlyMap<string, TemplateStats>,
  revisions?: TemplateScoreboard["revisions"],
): readonly TemplateListing[] {
  const files = revisionReader(home);
  return collectEntries(directory(home).refs, (ref) => ({
    ...describeFile(files.get(ref)),
    ...(stats === undefined ? {} : { stats: stats.get(ref) ?? EMPTY_TEMPLATE_STATS }),
    ...(revisions === undefined ? {} : { revisions: revisions.get(ref) ?? [] }),
  }));
}

/** A named query still returns the raw JSON that round-trips into
 * run_workflow, never the internal WorkflowSpec. */
export function workflowTemplatesHandler(
  home: string,
  stats?: () => TemplateScoreboard,
): ToolHandler {
  return (args: ToolArguments): string => {
    const name = args.name;
    if (name === undefined || name === null || (typeof name === "string" && name.trim() === "")) {
      return toolResult(undefined, { ...query(home, stats) });
    }
    if (typeof name !== "string") return toolError("'name' must be a string (a template ref)");
    const { templates, ...status } = query(home, stats, { name });
    const entry = templates[0];
    if (!entry || entry.error !== undefined) return toolError(entry?.error ?? "missing template");
    return toolResult(undefined, { ...entry, ...status });
  };
}
