import type Database from "better-sqlite3";

import type { Usage } from "../pricing/types.js";
import { usage } from "../pricing/usage.js";
import type { StateWarning } from "../state/locks.js";
import { WorkflowRepository } from "../state/workflow-repository.js";
import {
  CELL_IDENTITY_VERSION,
  type CacheLookup,
  type WorkflowCache,
  type WorkflowCacheOwnership,
} from "./cache.js";

/**
 * Run-scoped SQLite NodeCache under the live-ownership guard: every put
 * (cell + cost in one transaction) is refused unless the presenting token is
 * the run's exactly-current fence with the current holder of an unexpired
 * lease. Reads are unfenced: a cell that already landed is honest data.
 */
export class SqliteWorkflowCache implements WorkflowCache {
  private readonly onWrite: (() => void) | undefined;
  /** The ONE guarded-write primitive; this cache owns no SQL guard of its own. */
  private readonly repository: WorkflowRepository;

  public constructor(
    private readonly database: Database.Database,
    private readonly runId: string,
    private readonly ownershipOf: () => WorkflowCacheOwnership,
    options: {
      readonly onWrite?: () => void;
      readonly repository?: WorkflowRepository;
      // Issue #135: only used when `repository` is NOT supplied — the
      // production path (service.ts) always passes `store.repository`,
      // which already carries the store's own sink. This is the "or an
      // option" half of that composition, for a caller that builds a
      // SqliteWorkflowCache directly.
      readonly warning?: (warning: StateWarning) => void;
    } = {},
  ) {
    this.onWrite = options.onWrite;
    this.repository = options.repository ?? new WorkflowRepository(database, options.warning);
  }

  public get(runId: string, hash: string, nodeId?: string): CacheLookup {
    return this.lookup(runId, hash, nodeId);
  }

  private lookup(runId: string, hash: string, nodeId?: string): CacheLookup {
    // A replacement can change the output and remove its cost. Read both at
    // one snapshot. Only a missing cost row means no measurement, even for
    // a legacy cell whose writer skipped all-zero costs.
    const cell = this.database
      .prepare(
        `SELECT status, output_json, identity_version, cost.content_hash AS cost_hash,
                tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, reasoning_tokens
         FROM workflow_node_cache AS cell
         LEFT JOIN workflow_node_cost AS cost USING (run_id, content_hash)
         WHERE cell.run_id = ? AND cell.content_hash = ?`,
      )
      .get(runId, hash) as
      | {
          status: string;
          output_json: string | null;
          identity_version: string | null;
          cost_hash: string | null;
          tokens_in: bigint | null;
          tokens_out: bigint | null;
          cache_read_tokens: bigint | null;
          cache_write_tokens: bigint | null;
          reasoning_tokens: bigint | null;
        }
      | undefined;
    // Issue #461: "did (run_id, nodeId) ever land a cell, under ANY hash?"
    // tells a node that never ran apart from one whose identity just moved
    // (route pivot, prompt edit, a bumped CELL_IDENTITY_VERSION...) since
    // the cell this miss didn't find. Kept as its OWN early branch, ahead
    // of the plain undefined-cell return below (workflow-durability-named.ts
    // :117 anchors that exact line byte-for-byte).
    if (cell === undefined && nodeId !== undefined) {
      const miss = this.repository.hasCellForNode(runId, nodeId)
        ? "identity_changed"
        : "never_completed";
      return Object.freeze({ hit: false, output: null, cost: null, miss });
    }
    if (cell === undefined) return Object.freeze({ hit: false, output: null, cost: null });
    const output = cell.output_json === null ? null : (JSON.parse(cell.output_json) as unknown);
    const cost =
      cell.cost_hash === null
        ? null
        : usage({
            inputTokens: Number(cell.tokens_in),
            outputTokens: Number(cell.tokens_out),
            cacheReadTokens: Number(cell.cache_read_tokens ?? 0),
            cacheWriteTokens: Number(cell.cache_write_tokens ?? 0),
            reasoningTokens: Number(cell.reasoning_tokens ?? 0),
          });
    // Marked, never invalidated (decision 3, épico #458): the replay above
    // happens the same in all three cases — only the classification here
    // changes.
    const versionState =
      cell.identity_version === CELL_IDENTITY_VERSION
        ? "current"
        : cell.identity_version === null
          ? "unstamped"
          : "stale";
    return Object.freeze({ hit: true, output, cost, versionState });
  }

  public put(
    runId: string,
    hash: string,
    nodeId: string,
    output: unknown,
    cost: Usage | null,
    ownershipOverride?: WorkflowCacheOwnership,
  ): boolean {
    const ownership = ownershipOverride ?? this.ownershipOf();
    // The guarded cell write and cost replacement share a transaction.
    // Persist even all-zero measurements. Only null clears the cost.
    const ok = this.repository.putCacheCellWithCost(
      this.runId,
      hash,
      nodeId,
      output === null ? null : JSON.stringify(output),
      "complete",
      ownership,
      cost !== null
        ? {
            tokensIn: cost.inputTokens,
            tokensOut: cost.outputTokens,
            cacheRead: cost.cacheReadTokens,
            cacheWrite: cost.cacheWriteTokens,
            reasoning: cost.reasoningTokens,
          }
        : null,
      CELL_IDENTITY_VERSION,
    );
    if (ok) this.onWrite?.();
    return ok;
  }

  public totalCost(): Readonly<{ inputTokens: number; outputTokens: number }> {
    const split = this.totalSplit();
    return Object.freeze({ inputTokens: split.inputTokens, outputTokens: split.outputTokens });
  }

  public totalSplit(): Usage {
    const row = this.database
      .prepare(
        `SELECT COALESCE(SUM(tokens_in), 0) AS ti, COALESCE(SUM(tokens_out), 0) AS to_,
                COALESCE(SUM(cache_read_tokens), 0) AS cr,
                COALESCE(SUM(cache_write_tokens), 0) AS cw,
                COALESCE(SUM(reasoning_tokens), 0) AS rt
         FROM workflow_node_cost WHERE run_id = ?`,
      )
      .get(this.runId) as {
      readonly ti: bigint;
      readonly to_: bigint;
      readonly cr: bigint | null;
      readonly cw: bigint | null;
      readonly rt: bigint | null;
    };
    return usage({
      inputTokens: Number(row.ti),
      outputTokens: Number(row.to_),
      cacheReadTokens: Number(row.cr ?? 0),
      cacheWriteTokens: Number(row.cw ?? 0),
      reasoningTokens: Number(row.rt ?? 0),
    });
  }
}
