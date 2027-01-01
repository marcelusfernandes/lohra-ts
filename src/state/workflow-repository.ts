import { isDeepStrictEqual } from "node:util";
import type Database from "better-sqlite3";

import {
  carryResumeRecord,
  nextResumeRecord,
  ResumeRecordError,
  type ResumeEntry,
} from "../workflow/resume-record.js";
import { ResumeInputError } from "../workflow/resume-identity-json.js";
import { cancelledPayload } from "../workflow/delivery-recovery.js";
import { durableFromRow } from "../workflow/durable-view.js";

import { readTemplateLifecycle, recordTemplateUse } from "./template-uses.js";
import type { StateWarning } from "./locks.js";
import { safeInteger } from "./values.js";

export interface Ownership {
  readonly fence: number;
  readonly holder: string;
  readonly now: number;
}

export interface RunStateFields {
  readonly name: string | null;
  readonly owner: string | null;
  readonly status: string;
  readonly pauseReason: string | null;
  readonly pausePayloadJson: string | null;
  readonly specJson: string | null;
  readonly argsJson: string | null;
  readonly tokenBudget: number | null;
  readonly tainted: boolean;
  readonly progressJson: string | null;
  readonly auditSegmentId: string | null;
  /** #971: the run's template origin — every writer passes what it knows;
   * omitted means none (an inline spec). */
  readonly templateRef?: string | null;
  readonly templateHash?: string | null;
  readonly updatedAt: number;
  readonly fence: number | null;
  readonly holder: string | null;
  readonly now: number;
  readonly requireUnleased?: boolean;
}

/** #973: one (template, status) group of runs — `foldTemplateStats`
 * (`src/workflow/template-stats.ts`) turns these into the scoreboard. */
export interface TemplateRunStatusRow {
  readonly template_ref: string;
  /** Only present on the revision breakdown. Legacy runs have no hash. */
  readonly template_hash?: string | null;
  readonly status: string;
  readonly runs: number;
  readonly last_used_at: number;
  readonly tokens: number;
  /** Sources predating #1106 have no delivery counts. */
  readonly delivery_validated?: number;
  readonly delivery_failed?: number;
}

export interface CacheCostInput {
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly reasoning: number;
}

function refuse(
  warning: (warning: StateWarning) => void,
  what: string,
  runId: string,
  fence: number | null,
): false {
  warning({ cause: "STALE_FENCE_WRITE", runId, fence: fence ?? -1 });
  return false;
}

/**
 * THE ownership guard — one shape, one place. Every owned write (state, cache,
 * node-cost, spend, and the combined cache+cost transaction) appends this same
 * suffix to its own statement: exact current fence, current holder, unexpired
 * lease. There is no second copy to drift, and no read-then-write window.
 */
function ownershipGuard(
  runId: string,
  ownership: Ownership,
): { readonly suffix: string; readonly params: readonly unknown[] } {
  return {
    suffix: `
       FROM (SELECT 1 AS dual)
       JOIN workflow_run_fence f ON f.run_id = ? AND f.fence = ?
       JOIN workflow_run_locks l ON l.run_id = ? AND l.holder = ?
         AND l.expires_at > ?`,
    params: [runId, ownership.fence, runId, ownership.holder, ownership.now],
  };
}

function ints(values: readonly number[]): number[] {
  return values.map((value) => {
    const numeric = Math.trunc(value);
    if (!Number.isSafeInteger(numeric)) {
      throw new RangeError(`workflow cost value ${String(value)} is not a safe integer`);
    }
    return numeric;
  });
}

/**
 * The durable run-state store over the six workflow tables the schema already
 * carries (T03). One shared ownership primitive backs every owned write.
 *
 * T16 hardening (registered divergence from the oracle, never normalized):
 * the oracle's fenced writes accept any token >= the current fence and keep
 * landing after release; here an owned write demands, inside the write's own
 * statement, (i) fence EXACTLY equal to the current one, (ii) the current
 * holder of the lease, and (iii) that lease not yet expired. Post-release,
 * post-expiry, wrong-holder, stale and forged tokens are all refused by SQL.
 */
export class WorkflowRepository {
  public constructor(
    private readonly database: Database.Database,
    private readonly warning: (warning: StateWarning) => void = () => undefined,
  ) {}

  // --- the durable line (workflow_run_state) --------------------------------

  private requireOwnership(runId: string, ownership: Ownership): void {
    const guard = ownershipGuard(runId, ownership);
    if (!this.database.prepare("SELECT 1" + guard.suffix).get(...guard.params))
      throw new ResumeRecordError("ownership");
  }

  public changeResumeRecord(
    runId: string,
    action: "prepare" | "confirm",
    entry: ResumeEntry,
    ownershipOf: () => Ownership,
  ) {
    return this.database
      .transaction(() => {
        const owner = ownershipOf();
        this.requireOwnership(runId, owner);
        const current = () => {
          const check = ownershipOf();
          if (check.holder !== owner.holder || check.fence !== owner.fence)
            throw new ResumeRecordError("ownership");
          return check;
        };
        const row = this.getRunState(runId);
        if (!row) throw new ResumeRecordError("missing_run");
        const { result, write } = nextResumeRecord(runId, row.pause_payload_json, action, entry);
        if (write !== null) {
          const written = this.ownedWrite(
            "UPDATE workflow_run_state AS target SET pause_payload_json = ?",
            [write],
            current(),
            "resume decision",
            runId,
            " WHERE target.run_id = f.run_id",
          );
          if (
            !written ||
            !isDeepStrictEqual(this.getRunState(runId), { ...row, pause_payload_json: write })
          )
            throw new ResumeRecordError("storage");
        }
        // Revalidar inclusive no replay sem UPDATE. Um trigger ou a passagem
        // do tempo pode invalidar a posse antes do COMMIT.
        this.requireOwnership(runId, current());
        return result;
      })
      .immediate();
  }

  public putRunState(runId: string, fields: RunStateFields): boolean {
    try {
      return this.database
        .transaction(() => {
          if (fields.requireUnleased === true && fields.status === "cancelled")
            return this.cancelUnleasedRun(runId, fields);
          const before: unknown = this.database
            .prepare("SELECT pause_payload_json FROM workflow_run_state WHERE run_id = ?")
            .pluck()
            .get(runId);
          const pausePayloadJson = carryResumeRecord(runId, before, fields.pausePayloadJson);
          if (pausePayloadJson === undefined) return this.writeRunState(runId, fields);
          const written = this.writeRunState(runId, { ...fields, pausePayloadJson });
          if (!written || this.getRunState(runId)?.pause_payload_json !== pausePayloadJson)
            throw new ResumeRecordError("storage");
          if (fields.requireUnleased !== true) {
            this.requireOwnership(runId, {
              holder: fields.holder ?? "",
              fence: fields.fence ?? -1,
              now: fields.now,
            });
          }
          return true;
        })
        .immediate();
    } catch (error) {
      if (error instanceof ResumeRecordError || error instanceof ResumeInputError) return false;
      if (error instanceof Error && /database is locked/i.test(error.message))
        return refuse(this.warning, "run line", runId, fields.fence);
      throw error;
    }
  }

  private cancelUnleasedRun(runId: string, fields: RunStateFields): boolean {
    // The caller's view may predate a full acquisition, write and release.
    // Read the source row inside the same IMMEDIATE transaction as the write.
    const current = this.getRunState(runId);
    if (current === null) return refuse(this.warning, "run line", runId, fields.fence);
    const payload = cancelledPayload(durableFromRow(current));
    const pausePayloadJson =
      carryResumeRecord(runId, current.pause_payload_json, payload) ?? payload;
    const updatedAt = Math.max(Number(current.updated_at), fields.updatedAt);
    const written = this.writeRunState(
      runId,
      { ...fields, pauseReason: null, pausePayloadJson, updatedAt },
      current,
    );
    if (
      written &&
      !isDeepStrictEqual(this.getRunState(runId), {
        ...current,
        status: "cancelled",
        pause_reason: null,
        pause_payload_json: pausePayloadJson,
        updated_at: updatedAt,
      })
    )
      throw new ResumeRecordError("storage");
    return written;
  }

  private writeRunState(
    runId: string,
    fields: RunStateFields,
    current?: Readonly<Record<string, unknown>>,
  ): boolean {
    // Ownerless writes demand — folded
    // into the SAME statement — that nobody holds a live lease on the run.
    //
    // That ONE condition is the whole guard. An earlier version also demanded
    // `NOT EXISTS (fence > presented)` with a presented token of -1, which can
    // never hold: the fence deliberately survives release, so every run that
    // was ever acquired keeps fence >= 1 and the ownerless write was refused
    // forever. Ownerless means "nobody owns it", not "nobody ever did".
    const unleased = fields.requireUnleased === true;
    if (unleased) {
      const sql = `INSERT OR REPLACE INTO workflow_run_state
         (run_id, name, owner, status, pause_reason, pause_payload_json,
          spec_json, args_json, token_budget, tainted, progress_json,
          audit_segment_id, template_ref, template_hash, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM workflow_run_locks WHERE run_id = ? AND expires_at > ?
         )`;
      const source = current ?? {
        name: fields.name,
        owner: fields.owner,
        spec_json: fields.specJson,
        args_json: fields.argsJson,
        token_budget: fields.tokenBudget,
        tainted: fields.tainted ? 1 : 0,
        progress_json: fields.progressJson,
        audit_segment_id: fields.auditSegmentId,
        template_ref: fields.templateRef ?? null,
        template_hash: fields.templateHash ?? null,
      };
      const values: unknown[] = [
        runId,
        source.name,
        source.owner,
        fields.status,
        fields.pauseReason,
        fields.pausePayloadJson,
        source.spec_json,
        source.args_json,
        source.token_budget,
        source.tainted,
        source.progress_json,
        source.audit_segment_id,
        source.template_ref,
        source.template_hash,
        fields.updatedAt,
        runId,
        fields.now,
      ];
      try {
        const result = this.database.prepare(sql).run(...values);
        if (result.changes > 0) return true;
      } catch (error) {
        if (error instanceof Error && /database is locked/i.test(error.message)) {
          return refuse(this.warning, "run line", runId, fields.fence);
        }
        throw error;
      }
      return refuse(this.warning, "run line", runId, fields.fence);
    }
    if (!fields.templateRef || !fields.templateHash || fields.status === "running") {
      return this.putOwnedRunState(runId, fields);
    }
    return this.database.transaction(() => {
      const written = this.putOwnedRunState(runId, fields);
      if (written) recordTemplateUse(this.database, runId, fields);
      return written;
    })();
  }

  private putOwnedRunState(runId: string, fields: RunStateFields): boolean {
    // Owned write: the shared live-ownership triple in the write's own
    // statement — the fence=? / holder / expires_at columns of the fields
    // feed the same primitive every other owned write uses.
    return this.ownedWrite(
      `INSERT OR REPLACE INTO workflow_run_state
       (run_id, name, owner, status, pause_reason, pause_payload_json,
        spec_json, args_json, token_budget, tainted, progress_json,
        audit_segment_id, template_ref, template_hash, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?`,
      [
        runId,
        fields.name,
        fields.owner,
        fields.status,
        fields.pauseReason,
        fields.pausePayloadJson,
        fields.specJson,
        fields.argsJson,
        fields.tokenBudget,
        fields.tainted ? 1 : 0,
        fields.progressJson,
        fields.auditSegmentId,
        fields.templateRef ?? null,
        fields.templateHash ?? null,
        fields.updatedAt,
      ],
      { fence: fields.fence ?? -1, holder: fields.holder ?? "", now: fields.now },
      "run line",
      runId,
    );
  }

  /** A node start only changes the running snapshot. Keep the spec, counters,
   * pause payload and origin untouched. The UPDATE ... FROM joins the same
   * live fence as every owned INSERT and targets only that run. */
  public markNodeRunning(runId: string, progressJson: string, ownership: Ownership): boolean {
    return this.ownedWrite(
      "UPDATE workflow_run_state AS target SET progress_json = ?, updated_at = ?",
      [progressJson, ownership.now],
      ownership,
      "node progress",
      runId,
      " WHERE target.run_id = f.run_id AND target.status = 'running'",
    );
  }

  public getRunState(runId: string): Record<string, unknown> | null {
    const row = this.database
      .prepare("SELECT * FROM workflow_run_state WHERE run_id = ?")
      .get(runId) as Record<string, unknown> | undefined;
    return row ?? null;
  }

  public recentRunStates(limit: number): readonly Record<string, unknown>[] {
    return this.database
      .prepare("SELECT * FROM workflow_run_state ORDER BY updated_at DESC LIMIT ?")
      .all(Math.max(0, Math.trunc(limit))) as readonly Record<string, unknown>[];
  }

  /** #973: runs started from a library template, grouped by template and
   * status, with their last update and summed token spend — inline runs
   * (`template_ref IS NULL`) never enter the scoreboard. */
  public templateRunStats(limit: number, byRevision = false): readonly TemplateRunStatusRow[] {
    const hash = byRevision ? "s.template_hash" : "NULL";
    // CASE short-circuits json_extract on malformed or absent legacy payloads.
    // Count within each group, so mixed verdicts never use extra rows of LIMIT.
    const verdict = `CASE WHEN json_valid(s.pause_payload_json)
                          THEN json_extract(s.pause_payload_json, '$.delivery_status') END`;
    const rows = this.database
      .prepare(
        `SELECT s.template_ref AS template_ref, ${hash} AS template_hash,
                s.status AS status, COUNT(*) AS runs,
                COUNT(*) FILTER (WHERE s.status = 'complete'
                                 AND ${verdict} = 'validated') AS delivery_validated,
                COUNT(*) FILTER (WHERE s.status IN ('complete', 'degraded', 'failed')
                                 AND ${verdict} = 'failed') AS delivery_failed,
                MAX(s.updated_at) AS last_used_at,
                SUM(COALESCE(p.tokens_in, 0) + COALESCE(p.tokens_out, 0)) AS tokens
           FROM workflow_run_state s
           LEFT JOIN workflow_run_spend p ON p.run_id = s.run_id
          WHERE s.template_ref IS NOT NULL
          GROUP BY s.template_ref, ${hash}, s.status
          ORDER BY s.template_ref, ${hash}, s.status
          LIMIT ?`,
      )
      .all(Math.max(0, Math.trunc(limit))) as readonly Record<string, unknown>[];
    return rows.map((row) => ({
      template_ref: String(row.template_ref),
      ...(byRevision
        ? { template_hash: typeof row.template_hash === "string" ? row.template_hash : null }
        : {}),
      status: String(row.status),
      runs: Number(row.runs ?? 0),
      delivery_validated: Number(row.delivery_validated),
      delivery_failed: Number(row.delivery_failed),
      last_used_at: Number(row.last_used_at ?? 0),
      tokens: Number(row.tokens ?? 0),
    }));
  }

  /** Read both levels at one snapshot. A busy template can exhaust the
   * revision cap without displacing another template's #973 totals. */
  public templateScoreboardRows(limit: number) {
    return this.database.transaction(() => ({
      totals: this.templateRunStats(limit),
      revisions: this.templateRunStats(limit, true),
    }))();
  }

  /** Resolve every recommendation in a response at the same SQLite snapshot. */
  public templateSnapshot<T>(read: () => T): T {
    return this.database.transaction(read)();
  }

  public templateLifecycle(
    ref: string,
    hash: string,
    meta: Readonly<Record<string, unknown>>,
  ): import("../workflow/template-lifecycle.js").TemplateLifecycle {
    return readTemplateLifecycle(this.database, ref, hash, meta);
  }

  public runStatesByPause(pauseReason: string, limit: number): readonly Record<string, unknown>[] {
    return this.database
      .prepare(
        `SELECT * FROM workflow_run_state WHERE status = 'paused' AND pause_reason = ?
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(pauseReason, Math.max(0, Math.trunc(limit))) as readonly Record<string, unknown>[];
  }

  // --- node cache + cost -------------------------------------------------------

  public getCacheCell(
    runId: string,
    hash: string,
  ): { status: string; outputJson: string | null; identityVersion: string | null } | null {
    const row = this.database
      .prepare(
        `SELECT status, output_json, identity_version
         FROM workflow_node_cache WHERE run_id = ? AND content_hash = ?`,
      )
      .get(runId, hash) as
      { status: string; output_json: string | null; identity_version: string | null } | undefined;
    return row === undefined
      ? null
      : { status: row.status, outputJson: row.output_json, identityVersion: row.identity_version };
  }

  /**
   * Issue #461: "did (run_id, node_id) ever land a cell, under ANY hash?" —
   * the question `SqliteWorkflowCache.lookup` asks on a miss to tell a node
   * that never ran (`never_completed`) apart from one whose cell identity
   * just moved under it (`identity_changed`). Keyed by `node_id`, never by
   * `content_hash` — the whole point is a hash the current lookup DIDN'T
   * find.
   */
  public hasCellForNode(runId: string, nodeId: string): boolean {
    const row = this.database
      .prepare("SELECT 1 FROM workflow_node_cache WHERE run_id = ? AND node_id = ? LIMIT 1")
      .get(runId, nodeId);
    return row !== undefined;
  }

  public putCacheCell(
    runId: string,
    hash: string,
    nodeId: string,
    outputJson: string | null,
    status: string,
    ownership: Ownership,
  ): boolean {
    return this.ownedWrite(
      `INSERT OR REPLACE INTO workflow_node_cache
       (content_hash, run_id, node_id, output_json, status, updated_at)
       SELECT ?, ?, ?, ?, ?, ?`,
      [hash, runId, nodeId, outputJson, status, ownership.now],
      ownership,
      "node cache",
      runId,
    );
  }

  /**
   * The cell AND what it cost, ONE transaction: the cell's INSERT carries the
   * ownership guard; the cost INSERT or DELETE only runs after success in the
   * same transaction. Refused cell → rollback, nothing written ("priced or
   * absent"); a cost failure rolls the cell back too. The DIRECT node-cost
   * write keeps its own guard — see putCacheCost.
   */
  public putCacheCellWithCost(
    runId: string,
    hash: string,
    nodeId: string,
    outputJson: string | null,
    status: string,
    ownership: Ownership,
    cost: CacheCostInput | null,
    identityVersion?: string,
  ): boolean {
    const guard = ownershipGuard(runId, ownership);
    const cellSql = `INSERT OR REPLACE INTO workflow_node_cache
           (content_hash, run_id, node_id, output_json, status, updated_at)
           SELECT ?, ?, ?, ?, ?, ?`;
    const write = this.database.transaction(() => {
      const cell = this.database
        .prepare(`${cellSql}${guard.suffix}`)
        .run(hash, runId, nodeId, outputJson, status, ownership.now, ...guard.params);
      // Issue #461: the identity_version carimbo, same transaction as the
      // cell it stamps — `cell.changes !== 0` mirrors the refusal check two
      // lines below without touching it (`combined-cell-guard-removed`/
      // `combined-cost-escapes-refusal`, workflow-durability-guard.ts,
      // anchor byte-for-byte on the guarded INSERT and the refusal branch).
      if (cell.changes !== 0 && identityVersion !== undefined) {
        this.database
          .prepare(
            "UPDATE workflow_node_cache SET identity_version = ? WHERE run_id = ? AND content_hash = ?",
          )
          .run(identityVersion, runId, hash);
      }
      if (cell.changes === 0) return false;
      if (cost !== null) {
        this.database
          .prepare(
            `INSERT OR REPLACE INTO workflow_node_cost
             (run_id, content_hash, tokens_in, tokens_out, cache_read_tokens,
              cache_write_tokens, reasoning_tokens)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            runId,
            hash,
            ...ints([
              cost.tokensIn,
              cost.tokensOut,
              cost.cacheRead,
              cost.cacheWrite,
              cost.reasoning,
            ]),
          );
      } else {
        // A replacement must not inherit its predecessor's measurement.
        // Only the current cell changes here, never the run's spend ledger.
        this.database
          .prepare("DELETE FROM workflow_node_cost WHERE run_id = ? AND content_hash = ?")
          .run(runId, hash);
      }
      return true;
    });
    try {
      // A refused cell is a refused WRITE: it logs its cause like every other
      // owned write, and the cost half never happened.
      return write.immediate() || refuse(this.warning, "node cache", runId, ownership.fence);
    } catch (error) {
      if (error instanceof Error && /database is locked/i.test(error.message)) {
        return refuse(this.warning, "node cache", runId, ownership.fence);
      }
      throw error;
    }
  }

  public getCacheCost(
    runId: string,
    hash: string,
  ): {
    tokensIn: number;
    tokensOut: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning: number;
  } | null {
    const row = this.database
      .prepare(
        `SELECT tokens_in, tokens_out, cache_read_tokens, cache_write_tokens,
                reasoning_tokens
         FROM workflow_node_cost WHERE run_id = ? AND content_hash = ?`,
      )
      .get(runId, hash) as
      | {
          readonly tokens_in: bigint;
          readonly tokens_out: bigint;
          readonly cache_read_tokens: bigint | null;
          readonly cache_write_tokens: bigint | null;
          readonly reasoning_tokens: bigint | null;
        }
      | undefined;
    if (row === undefined) return null;
    return {
      tokensIn: safeInteger(row.tokens_in, "workflow_node_cost.tokens_in"),
      tokensOut: safeInteger(row.tokens_out, "workflow_node_cost.tokens_out"),
      cacheRead:
        row.cache_read_tokens === null ? 0 : safeInteger(row.cache_read_tokens, "cache_read"),
      cacheWrite:
        row.cache_write_tokens === null ? 0 : safeInteger(row.cache_write_tokens, "cache_write"),
      reasoning: row.reasoning_tokens === null ? 0 : safeInteger(row.reasoning_tokens, "reasoning"),
    };
  }

  public putCacheCost(
    runId: string,
    hash: string,
    tokensIn: number,
    tokensOut: number,
    cacheRead: number,
    cacheWrite: number,
    reasoning: number,
    ownership: Ownership,
  ): boolean {
    return this.ownedWrite(
      `INSERT OR REPLACE INTO workflow_node_cost
       (run_id, content_hash, tokens_in, tokens_out, cache_read_tokens,
        cache_write_tokens, reasoning_tokens)
       SELECT ?, ?, ?, ?, ?, ?, ?`,
      [runId, hash, ...ints([tokensIn, tokensOut, cacheRead, cacheWrite, reasoning])],
      ownership,
      "cell cost",
      runId,
    );
  }

  public cacheCostTotals(runId: string): { tokensIn: number; tokensOut: number } {
    const row = this.database
      .prepare(
        `SELECT COALESCE(SUM(tokens_in), 0) AS ti, COALESCE(SUM(tokens_out), 0) AS to_
         FROM workflow_node_cost WHERE run_id = ?`,
      )
      .get(runId) as { readonly ti: bigint; readonly to_: bigint };
    return {
      tokensIn: safeInteger(row.ti, "sum(tokens_in)"),
      tokensOut: safeInteger(row.to_, "sum(tokens_out)"),
    };
  }

  public cacheCostSplit(runId: string): {
    cacheRead: number;
    cacheWrite: number;
    reasoning: number;
  } {
    const row = this.database
      .prepare(
        `SELECT COALESCE(SUM(cache_read_tokens), 0) AS cr,
                COALESCE(SUM(cache_write_tokens), 0) AS cw,
                COALESCE(SUM(reasoning_tokens), 0) AS rt
         FROM workflow_node_cost WHERE run_id = ?`,
      )
      .get(runId) as {
      readonly cr: bigint | null;
      readonly cw: bigint | null;
      readonly rt: bigint | null;
    };
    return {
      cacheRead: row.cr === null ? 0 : safeInteger(row.cr, "split cache_read"),
      cacheWrite: row.cw === null ? 0 : safeInteger(row.cw, "split cache_write"),
      reasoning: row.rt === null ? 0 : safeInteger(row.rt, "split reasoning"),
    };
  }

  // --- run-level token ledger (workflow_run_spend) ------------------------------

  public getRunSpend(runId: string): Record<string, unknown> | null {
    const row = this.database
      .prepare(
        `SELECT token_budget, tokens_in, tokens_out, cache_read_tokens,
                cache_write_tokens, reasoning_tokens
         FROM workflow_run_spend WHERE run_id = ?`,
      )
      .get(runId) as Record<string, unknown> | undefined;
    return row ?? null;
  }

  public putRunSpend(
    runId: string,
    tokenBudget: number | null,
    tokensIn: number,
    tokensOut: number,
    cacheRead: number,
    cacheWrite: number,
    reasoning: number,
    ownership: Ownership,
  ): boolean {
    return this.ownedWrite(
      `INSERT OR REPLACE INTO workflow_run_spend
       (run_id, token_budget, tokens_in, tokens_out, cache_read_tokens,
        cache_write_tokens, reasoning_tokens, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?`,
      [
        runId,
        tokenBudget,
        ...ints([tokensIn, tokensOut, cacheRead, cacheWrite, reasoning]),
        ownership.now,
      ],
      ownership,
      "run ledger",
      runId,
    );
  }

  // --- the single shared ownership primitive --------------------------------------

  private ownedWrite(
    sql: string,
    values: readonly unknown[],
    ownership: Ownership,
    what: string,
    runId: string,
    where = "",
  ): boolean {
    // One primitive, one shape: exact fence + live holder + unexpired lease,
    // appended to the write's own statement (never read-then-write). SQLite
    // needs the JOINs after a FROM-dual source, never directly after SELECT.
    const guard = ownershipGuard(runId, ownership);
    try {
      const result = this.database
        .prepare(`${sql}${guard.suffix}${where}`)
        .run(...values, ...guard.params);
      if (result.changes > 0) return true;
    } catch (error) {
      if (error instanceof Error && /database is locked/i.test(error.message)) {
        return refuse(this.warning, what, runId, ownership.fence);
      }
      throw error;
    }
    return refuse(this.warning, what, runId, ownership.fence);
  }
}
