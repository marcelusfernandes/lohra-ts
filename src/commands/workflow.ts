import type Database from "better-sqlite3";
import { dirname, join } from "node:path";

import { AuditRepository } from "../state/audit-repository.js";
import { openStateDatabase } from "../state/connection.js";
import { StateError } from "../state/errors.js";
import { NoticesRepository, type PublicNotice } from "../state/notices-repository.js";
import { WorkflowRepository } from "../state/workflow-repository.js";
import { parseAuditQuery } from "../workflow/audit-query.js";
import { readTemplateStats, type TemplateStats } from "../workflow/template-stats.js";
import {
  readTemplateLibrary,
  OPERATOR_TEMPLATES_DIR,
  type TemplateListing,
} from "../workflow/templates.js";
import type { PublicAuditEvent } from "../workflow/audit-model.js";
import { ESCALATED_HINT, ESCALATED_PAUSE } from "../workflow/service-rollup.js";
import { productionWarningSink } from "../workflow/ownership-store.js";
import {
  CHECKPOINT_HINT,
  CHECKPOINT_PAUSE,
  durableFromRow,
  STALE_HINT,
  TOKEN_BUDGET_HINT,
  TOKEN_BUDGET_PAUSE,
  USER_PAUSE,
  USER_PAUSE_HINT,
} from "../workflow/service.js";

export interface WorkflowCommandOptions {
  readonly action: "list" | "watch" | "audit" | "notices" | "templates";
  readonly databasePath: string;
  /** #973: the operator home whose `workflows/` library `templates` lists —
   * defaults to the database's own directory (`<home>/state.db`). */
  readonly home?: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly stdout: (value: string) => void;
  readonly stderr: (value: string) => void;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly now?: () => number;
}

const TERMINAL = new Set(["complete", "completed", "failed", "cancelled", "paused", "degraded"]);

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function renderProgress(row: Readonly<Record<string, unknown>>, running: boolean): string {
  const raw = text(row.progress_json);
  if (!raw) return running ? "nodes pending" : "nodes unavailable";
  try {
    const parsed = JSON.parse(raw) as Readonly<Record<string, unknown>> | null;
    const done = parsed?.done;
    const total = parsed?.total;
    if (typeof total !== "number" || total <= 0 || typeof done !== "number") {
      return "nodes unavailable";
    }
    return `${String(Math.trunc(done))}/${String(Math.trunc(total))} nodes`;
  } catch {
    return "nodes unavailable (invalid progress)";
  }
}

type RecordedSpend = ReturnType<WorkflowRepository["getRunSpend"]> | "invalid";

function readListSpend(repository: WorkflowRepository, runId: string): RecordedSpend {
  try {
    return repository.getRunSpend(runId);
  } catch (error) {
    if (
      error instanceof StateError &&
      (error.code === "SQLITE_WORKFLOW_COST_INVALID" || error.code === "SQLITE_INTEGER_UNSAFE")
    ) {
      return "invalid";
    }
    throw error;
  }
}

/** A stretch seeds its ledger at launch and consolidates it on settlement.
 * While running, a nonzero seed is spend carried from earlier stretches. */
function renderSpend(spend: RecordedSpend, budget: number | null, running: boolean): string {
  if (spend === "invalid") return "tokens unavailable (invalid spend)";
  const tokens = spend === null ? null : Number(spend.tokens_in) + Number(spend.tokens_out);
  if (tokens === null || (running && tokens === 0)) {
    const limit = budget === null ? "" : ` (budget ${String(budget)})`;
    return `tokens ${running ? "pending" : "unavailable"}${limit}`;
  }
  const limit = budget === null ? "" : `/${String(budget)}`;
  const over = budget !== null && tokens > budget ? ` (+${String(tokens - budget)} over)` : "";
  return `${running ? "partial " : ""}${String(tokens)}${limit} tok${over}`;
}

function isStale(
  database: Database.Database,
  row: Readonly<Record<string, unknown>>,
  now: number,
): boolean {
  if (String(row.status) !== "running") return false;
  return (
    database
      .prepare("SELECT 1 FROM workflow_run_locks WHERE run_id=? AND expires_at > ?")
      .get(row.run_id, now) === undefined
  );
}

/** The retry hint for a `pause_reason` (`src/workflow/service.ts`, the same
 * text `run_workflow`'s tool surface returns). `quota_exhausted` has none —
 * it auto-resumes; there's nothing for the operator to do. */
function pauseHint(pauseReason: string): string | null {
  if (pauseReason === CHECKPOINT_PAUSE) return CHECKPOINT_HINT;
  if (pauseReason === ESCALATED_PAUSE) return ESCALATED_HINT;
  if (pauseReason === TOKEN_BUDGET_PAUSE) return TOKEN_BUDGET_HINT;
  if (pauseReason === USER_PAUSE) return USER_PAUSE_HINT;
  return null;
}

/** `seq  event_type  node_path  sub_id?  segment_id[:8]` — one line per
 * ledger event, for `--events` (issue #369). */
function renderAuditLine(event: PublicAuditEvent): string {
  const identity = event.identity;
  const nodePath = Array.isArray(identity.node_path) ? identity.node_path.join(".") : "";
  const subId = typeof identity.sub_id === "string" ? ` ${identity.sub_id}` : "";
  const segmentId =
    typeof identity.segment_id === "string" ? ` ${identity.segment_id.slice(0, 8)}` : "";
  return `${String(event.seq)}  ${event.event_type}  ${nodePath}${subId}${segmentId}`.trimEnd();
}

function lastUsed(stats: TemplateStats): string {
  return stats.last_used_at === null
    ? "never"
    : new Date(stats.last_used_at * 1_000).toISOString().slice(0, 16).replace("T", " ");
}

function renderScore(stats: TemplateStats): string {
  const { validated, failed, unverified } = stats.delivery;
  const delivery = [validated, failed, unverified].join("/");
  return `  ${String(stats.runs)} runs  ${String(stats.complete)} complete  ${String(stats.degraded)}/${String(stats.failed)} degraded/failed  last ${lastUsed(stats)}  ~${String(stats.avg_tokens)} tok  delivery ${delivery} validated/failed/unverified`;
}

/** Preserve the #973 totals line and indent the breakdown below it. */
function renderTemplateLine(entry: TemplateListing): string {
  if (entry.error !== undefined) return `${entry.ref}  error: ${entry.error}`;
  const score = entry.stats === undefined ? "" : renderScore(entry.stats);
  const life = entry.lifecycle;
  const current = entry.hash ? "  current " + entry.hash : "";
  const state = life
    ? `  ${life.state} ${life.reason}  successes ${String(life.successes)} failures ${String(life.failures)}`
    : "";
  const fallback = entry.fallback ? `  fallback ${entry.fallback.ref}@${entry.fallback.hash}` : "";
  const issue = entry.fallback_error ? "  fallback unavailable: " + entry.fallback_error : "";
  const total =
    `${entry.ref}  ${entry.origin ?? "operator"}${score}  ${entry.name ?? ""}${current}${state}${fallback}${issue}`.trimEnd();
  const revisions = (entry.revisions ?? []).map(
    (revision) => `  revision ${revision.template_hash ?? "unknown"}${renderScore(revision.stats)}`,
  );
  return [total, ...revisions].join("\n");
}

/** `id  scope  kind  [acked]  message` — one line per notice, for the text
 * (non-`--json`) rendering of `lohra workflow notices` (issue #402). */
function renderNoticeLine(notice: PublicNotice): string {
  const acked = notice.acked_at !== null ? " (acked)" : "";
  return `${String(notice.id)}  ${notice.scope}  ${notice.kind}${acked}  ${notice.message}`;
}

/** Drains every not-yet-shown event from `after_seq` on, printing each one
 * exactly once and advancing the cursor past it — the durable ledger
 * (`AuditRepository`), because `watch` runs in a different process than
 * whatever launched the run and never sees `onLiveEvent` (that live surface
 * is `workflow_status.live_tail`, in-process only). Never re-reads what it
 * already printed, even across many `has_more` pages in one poll. */
function drainAuditEvents(
  audit: AuditRepository,
  runId: string,
  cursor: number,
  stdout: (value: string) => void,
): number {
  let after = cursor;
  for (;;) {
    const page = audit.query({ runId, afterSeq: after, limit: 100 });
    for (const event of page.events) stdout(`${renderAuditLine(event)}\n`);
    const next = typeof page.page.next_after_seq === "number" ? page.page.next_after_seq : after;
    if (page.events.length === 0 || next === after) return next;
    after = next;
    if (page.page.has_more !== true) return after;
  }
}

/** `: <kind>` for a run an `escalate` stopped (#981), so a list says what to look at; else nothing. */
function escalationKind(row: Readonly<Record<string, unknown>>, pauseReason: string): string {
  if (pauseReason !== ESCALATED_PAUSE) return "";
  const kind = durableFromRow(row).checkpoint?.kind;
  return typeof kind === "string" ? `: ${kind}` : "";
}

function render(
  database: Database.Database,
  row: Readonly<Record<string, unknown>>,
  now: number,
  recordedSpend: RecordedSpend,
): string {
  const runId = String(row.run_id);
  const status = text(row.status);
  const running = status === "running";
  const nodes = renderProgress(row, running);
  const budget =
    typeof row.token_budget === "bigint" || typeof row.token_budget === "number"
      ? Number(row.token_budget)
      : null;
  const spend = renderSpend(recordedSpend, budget, running);
  const stale = isStale(database, row, now) ? " (stale)" : "";
  const pauseReason = status === "paused" ? text(row.pause_reason) : "";
  const pauseSuffix =
    pauseReason !== "" ? ` (${pauseReason}${escalationKind(row, pauseReason)})` : "";
  return `${runId}  ${status}${stale}${pauseSuffix}  ${nodes}  ${spend}  ${text(row.name)}`.trimEnd();
}

export async function runWorkflowCommand(options: WorkflowCommandOptions): Promise<number> {
  const connection = openStateDatabase(options.databasePath);
  try {
    // Read-only here (list/watch/audit never take a lease or write a run
    // line), so no owned write of this repository's can ever be refused —
    // wired for coherence with the other two production sites (#135), not
    // because a warning is expected in practice.
    const repository = new WorkflowRepository(
      connection.database,
      productionWarningSink((message) => {
        options.stderr(`${message}\n`);
      }),
    );
    const now = options.now ?? (() => Date.now() / 1_000);
    if (options.action === "audit") {
      const parsed = parseAuditQuery(options.args);
      if ("error" in parsed) {
        options.stderr(`${parsed.error}\n`);
        return 2;
      }
      const page = new AuditRepository(connection.database).query(parsed.query);
      options.stdout(`${JSON.stringify(page, null, 2)}\n`);
      return 0;
    }
    if (options.action === "notices") {
      const notices = new NoticesRepository(connection.database);
      const json = options.args.json === true;
      const ackRaw = options.args.ack;
      if (ackRaw !== undefined) {
        const id = typeof ackRaw === "number" ? ackRaw : Number(ackRaw);
        if (!Number.isInteger(id) || id <= 0) {
          options.stderr("--ack requires a positive integer id\n");
          return 2;
        }
        const acked = notices.ack(id, "cli", now());
        if (json) options.stdout(`${JSON.stringify({ acked }, null, 2)}\n`);
        else options.stdout(acked ? `acked ${String(id)}\n` : `no notice ${String(id)} to ack\n`);
        return 0;
      }
      const runId =
        typeof options.args.run_id === "string" && options.args.run_id !== ""
          ? options.args.run_id
          : undefined;
      const afterSeq =
        typeof options.args.after_seq === "number" ? options.args.after_seq : undefined;
      // Issue #652: the operator, not a run's model, reads this listing —
      // `includeSessions: true` keeps the pre-#589 "omitted lists
      // everything" contract for this CLI even though the model-facing
      // tool (`workflow_notices`, `src/workflow/notices-tool.ts`) now
      // defaults to excluding `session:*`. Has no effect when `runId` is
      // given: a `run:<id>` scoped query always returns its own rows.
      const page = notices.list({
        ...(runId === undefined ? {} : { scope: `run:${runId}` }),
        includeAcked: options.args.all === true,
        includeSessions: true,
        ...(afterSeq === undefined ? {} : { afterSeq }),
      });
      if (json) {
        options.stdout(`${JSON.stringify(page, null, 2)}\n`);
      } else if (page.notices.length === 0) {
        options.stdout("no notices\n");
      } else {
        for (const notice of page.notices) options.stdout(`${renderNoticeLine(notice)}\n`);
      }
      return 0;
    }
    if (options.action === "templates") {
      const home = options.home ?? dirname(options.databasePath);
      const library = readTemplateLibrary(home, () => readTemplateStats(repository));
      const { templates } = library;
      if (library.stats_error !== undefined)
        options.stderr(`template stats unavailable: ${library.stats_error}\n`);
      if (library.stats_truncated)
        options.stderr("template stats truncated at the row cap — counts are incomplete\n");
      if (options.args.json === true) {
        options.stdout(`${JSON.stringify(library, null, 2)}\n`);
      } else if (templates.length === 0) {
        options.stdout(`no workflow templates in ${join(home, OPERATOR_TEMPLATES_DIR)}\n`);
      } else {
        for (const entry of templates) options.stdout(`${renderTemplateLine(entry)}\n`);
      }
      return 0;
    }
    const limit = Math.min(100, Math.max(0, Number(options.args.limit ?? 20)));
    if (options.action === "list") {
      const lines = repository.recentRunStates(limit).map((row) => {
        const spend = readListSpend(repository, String(row.run_id));
        return render(connection.database, row, now(), spend);
      });
      options.stdout(lines.length === 0 ? "no workflow runs\n" : `${lines.join("\n")}\n`);
      return 0;
    }
    let runId = typeof options.args.run_id === "string" ? options.args.run_id : undefined;
    if (runId === undefined && options.args.last === true) {
      const recent = repository.recentRunStates(1)[0]?.run_id;
      runId = typeof recent === "string" && recent !== "" ? recent : undefined;
    }
    if (runId === undefined) {
      options.stderr("watch needs a run id (or --last)\n");
      return 2;
    }
    let row = repository.getRunState(runId);
    if (row === null) {
      options.stderr(`no workflow run '${runId}'\n`);
      return 1;
    }
    let previous: string | undefined;
    const sleep =
      options.sleep ??
      ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    const poll = Math.max(0, Number(options.args.poll ?? 2) * 1_000);
    const showEvents = options.args.events === true;
    const audit = showEvents ? new AuditRepository(connection.database) : undefined;
    let eventsCursor = 0;
    for (;;) {
      row = repository.getRunState(runId);
      if (row === null) {
        options.stderr(`workflow run '${runId}' is gone\n`);
        return 1;
      }
      if (audit !== undefined)
        eventsCursor = drainAuditEvents(audit, runId, eventsCursor, options.stdout);
      const line = render(connection.database, row, now(), repository.getRunSpend(runId));
      if (line !== previous) {
        options.stdout(`${line}\n`);
        previous = line;
      }
      if (TERMINAL.has(String(row.status))) {
        if (String(row.status) === "paused") {
          const hint = pauseHint(text(row.pause_reason));
          if (hint !== null) options.stderr(`${hint}\n`);
        }
        return 0;
      }
      if (isStale(connection.database, row, now())) {
        options.stderr(`${STALE_HINT}\n`);
        return 0;
      }
      await sleep(poll);
    }
  } finally {
    connection.close();
  }
}
