import type Database from "better-sqlite3";

import { safeInteger } from "./values.js";
import { readWorkflowSpendTotal } from "./workflow-cost-values.js";
import type { TemplateRunStatusRow } from "./workflow-repository.js";

export function readTemplateRunStats(
  database: Database.Database,
  limit: number,
  byRevision: boolean,
): readonly TemplateRunStatusRow[] {
  const hash = byRevision ? "s.template_hash" : "NULL";
  const revisionMatch = byRevision ? "AND s.template_hash IS g.template_hash" : "";
  // CASE short-circuits json_extract on malformed or absent legacy payloads.
  const verdict = `CASE WHEN json_valid(s.pause_payload_json)
                        THEN json_extract(s.pause_payload_json, '$.delivery_status') END`;
  // Apply the cap to groups, then stream just their runs in the same statement.
  const rows = database
    .prepare<[number], Record<string, unknown>>(
      `WITH groups AS MATERIALIZED (
         SELECT s.template_ref, ${hash} AS template_hash, s.status,
                ROW_NUMBER() OVER (ORDER BY s.template_ref, ${hash}, s.status) AS group_order,
                COUNT(*) AS runs,
                COUNT(*) FILTER (WHERE s.status = 'complete'
                                 AND ${verdict} = 'validated') AS delivery_validated,
                COUNT(*) FILTER (WHERE s.status IN ('complete', 'degraded', 'failed')
                                 AND ${verdict} = 'failed') AS delivery_failed,
                MAX(s.updated_at) AS last_used_at
           FROM workflow_run_state s
          WHERE s.template_ref IS NOT NULL
          GROUP BY s.template_ref, ${hash}, s.status
          ORDER BY s.template_ref, ${hash}, s.status
          LIMIT ?
       )
       SELECT g.*, p.run_id AS spend_run_id, p.tokens_in, p.tokens_out
         FROM groups g
         JOIN workflow_run_state s ON s.template_ref = g.template_ref
               AND s.status = g.status ${revisionMatch}
         LEFT JOIN workflow_run_spend p ON p.run_id = s.run_id`,
    )
    .iterate(Math.max(0, Math.trunc(limit)));

  const stats = new Map<number, TemplateRunStatusRow>();
  for (const row of rows) {
    const order = Number(row.group_order);
    const previous = stats.get(order);
    const spend = row.spend_run_id === null ? 0 : readWorkflowSpendTotal(row);
    const tokens = safeInteger((previous?.tokens ?? 0) + spend, "template group tokens");
    stats.set(order, {
      template_ref: String(row.template_ref),
      ...(byRevision
        ? { template_hash: typeof row.template_hash === "string" ? row.template_hash : null }
        : {}),
      status: String(row.status),
      runs: Number(row.runs),
      delivery_validated: Number(row.delivery_validated),
      delivery_failed: Number(row.delivery_failed),
      last_used_at: Number(row.last_used_at),
      tokens,
    });
  }
  return [...stats.entries()].sort(([first], [second]) => first - second).map(([, value]) => value);
}
