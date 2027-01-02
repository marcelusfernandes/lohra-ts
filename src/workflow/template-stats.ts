// Issue #973 (épico #969): the per-template scoreboard — how many runs each
// library template started (`template_ref`, #971), how they ended, when it
// was last used and what a run of it costs on average. A query over the
// rows that already exist (`workflow_run_state` + `workflow_run_spend`), no
// new table; `workflow_templates` and `lohra workflow templates` read it so
// the agent and the operator see the same numbers, and #949 has its input.
import { safeInteger } from "../state/values.js";
import type { TemplateRunStatusRow, WorkflowRepository } from "../state/workflow-repository.js";

/** Independent row budgets for (ref, status) and (ref, hash, status). */
export const TEMPLATE_STATS_ROW_LIMIT = 5_000;

export interface TemplateStats {
  readonly runs: number;
  readonly complete: number;
  readonly degraded: number;
  readonly failed: number;
  readonly paused: number;
  readonly cancelled: number;
  readonly running: number;
  /** Any other status (e.g. a future one) — counted, never dropped. */
  readonly other: number;
  /** Seconds since the epoch, `null` for a template never run. */
  readonly last_used_at: number | null;
  readonly avg_tokens: number;
  readonly delivery: {
    readonly validated: number;
    readonly failed: number;
    readonly unverified: number;
  };
}

export const EMPTY_TEMPLATE_STATS: TemplateStats = Object.freeze({
  runs: 0,
  complete: 0,
  degraded: 0,
  failed: 0,
  paused: 0,
  cancelled: 0,
  running: 0,
  other: 0,
  last_used_at: null,
  avg_tokens: 0,
  delivery: Object.freeze({ validated: 0, failed: 0, unverified: 0 }),
});

type StatusBucket = "complete" | "degraded" | "failed" | "paused" | "cancelled" | "running";
const BUCKETS: ReadonlySet<string> = new Set<StatusBucket>([
  "complete",
  "degraded",
  "failed",
  "paused",
  "cancelled",
  "running",
]);

interface Accumulator {
  counts: Record<StatusBucket | "other", number>;
  runs: number;
  tokens: number;
  validated: number;
  deliveryFailed: number;
  last: number | null;
}

function averageTokens(tokens: number, runs: number): number {
  if (runs === 0) return 0;
  const count = BigInt(runs);
  return Number((BigInt(tokens) + count / 2n) / count);
}

/** Folds the (template, status) rows into one `TemplateStats` per ref. */
export function foldTemplateStats(
  rows: readonly TemplateRunStatusRow[],
): ReadonlyMap<string, TemplateStats> {
  return foldBy(rows, (row) => row.template_ref);
}

function foldBy<K>(
  rows: readonly TemplateRunStatusRow[],
  keyOf: (row: TemplateRunStatusRow) => K,
): ReadonlyMap<K, TemplateStats> {
  const groups = new Map<K, Accumulator>();
  for (const row of rows) {
    const key = keyOf(row);
    const acc = groups.get(key) ?? {
      counts: {
        complete: 0,
        degraded: 0,
        failed: 0,
        paused: 0,
        cancelled: 0,
        running: 0,
        other: 0,
      },
      runs: 0,
      tokens: 0,
      validated: 0,
      deliveryFailed: 0,
      last: null,
    };
    const bucket = BUCKETS.has(row.status) ? (row.status as StatusBucket) : "other";
    acc.counts[bucket] += row.runs;
    acc.runs += row.runs;
    acc.tokens = safeInteger(acc.tokens + row.tokens, "template stats tokens");
    acc.validated += row.delivery_validated ?? 0;
    acc.deliveryFailed += row.delivery_failed ?? 0;
    acc.last = acc.last === null ? row.last_used_at : Math.max(acc.last, row.last_used_at);
    groups.set(key, acc);
  }
  const out = new Map<K, TemplateStats>();
  for (const [key, acc] of groups) {
    out.set(
      key,
      Object.freeze({
        runs: acc.runs,
        ...acc.counts,
        delivery: Object.freeze({
          validated: acc.validated,
          failed: acc.deliveryFailed,
          unverified: acc.runs - acc.validated - acc.deliveryFailed,
        }),
        last_used_at: acc.last,
        avg_tokens: averageTokens(acc.tokens, acc.runs),
      }),
    );
  }
  return out;
}

/** What `listTemplates` needs from the state database. */
export interface TemplateStatsSource extends Pick<
  WorkflowRepository,
  "templateSnapshot" | "templateLifecycle"
> {
  templateScoreboardRows(limit: number): {
    readonly totals: readonly TemplateRunStatusRow[];
    readonly revisions: readonly TemplateRunStatusRow[];
  };
}

export interface TemplateRevision {
  readonly template_hash: string | null;
  readonly stats: TemplateStats;
}

function foldRevisions(
  rows: readonly TemplateRunStatusRow[],
): ReadonlyMap<string, readonly TemplateRevision[]> {
  const groups = new Map<string, TemplateRunStatusRow[]>();
  for (const row of rows) {
    const group = groups.get(row.template_ref) ?? [];
    group.push(row);
    groups.set(row.template_ref, group);
  }
  const out = new Map<string, readonly TemplateRevision[]>();
  for (const [ref, group] of groups) {
    const stats = foldBy(group, (row) => row.template_hash ?? null);
    out.set(
      ref,
      Object.freeze(
        Array.from(stats, ([template_hash, score]) =>
          Object.freeze({ template_hash, stats: score }),
        ),
      ),
    );
  }
  return out;
}

/** The scoreboard plus whether the row cap cut it short — a truncated
 * scoreboard is said so, never passed off as complete. */
export interface TemplateScoreboard {
  readonly lifecycle: TemplateStatsSource["templateLifecycle"];
  readonly snapshot: TemplateStatsSource["templateSnapshot"];
  readonly byRef: ReadonlyMap<string, TemplateStats>;
  readonly revisions: ReadonlyMap<string, readonly TemplateRevision[]>;
  readonly truncated: boolean;
}

export function readTemplateStats(
  source: TemplateStatsSource,
  limit: number = TEMPLATE_STATS_ROW_LIMIT,
): TemplateScoreboard {
  const { totals, revisions } = source.templateScoreboardRows(limit);
  return {
    lifecycle: (ref, hash, meta) => source.templateLifecycle(ref, hash, meta),
    snapshot: (fn) => source.templateSnapshot(fn),
    byRef: foldTemplateStats(totals),
    revisions: foldRevisions(revisions),
    truncated: totals.length >= limit || revisions.length >= limit,
  };
}
