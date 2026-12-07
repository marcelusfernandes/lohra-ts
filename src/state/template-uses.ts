import type Database from "better-sqlite3";
import {
  lifecycleFromEvidence,
  templateOutcome,
  type Outcome,
  type Transition,
} from "../workflow/template-lifecycle.js";
import type { RunStateFields } from "./workflow-repository.js";

interface Use {
  readonly seq: bigint;
  readonly outcome: Outcome;
}

/** Called inside the transaction that just accepted a fenced run write.
 * The first verdict allocates an immutable SQLite sequence. A resumed run
 * can only worsen it. Its revision and its position never move. */
export function recordTemplateUse(
  db: Database.Database,
  runId: string,
  fields: RunStateFields,
): void {
  const { templateRef: ref, templateHash: hash } = fields;
  if (!ref || !hash) return;
  const outcome = templateOutcome(runId, fields);
  if (outcome === null) return;
  const seq = db
    .prepare(
      `
    INSERT INTO workflow_template_uses(run_id, template_ref, template_hash, outcome)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET outcome=excluded.outcome
    WHERE template_ref=excluded.template_ref AND template_hash=excluded.template_hash
      AND outcome<>excluded.outcome AND (outcome='validated' OR excluded.outcome='failed')
    RETURNING seq`,
    )
    .pluck()
    .get(runId, ref, hash, outcome) as bigint | undefined;
  if (seq === undefined) return;

  // Each transition depends only on this use and its predecessor. A late
  // correction can therefore invalidate at most two adjacent transitions.
  let previous = db
    .prepare(
      `
    SELECT outcome FROM workflow_template_uses
    WHERE template_ref=? AND template_hash=? AND seq<? ORDER BY seq DESC LIMIT 1`,
    )
    .pluck()
    .get(ref, hash, seq) as Outcome | undefined;
  const affected = db
    .prepare(
      `
    SELECT seq, outcome FROM workflow_template_uses
    WHERE template_ref=? AND template_hash=? AND seq>=? ORDER BY seq LIMIT 2`,
    )
    .all(ref, hash, seq) as Use[];
  const update = db.prepare("UPDATE workflow_template_uses SET transition=? WHERE seq=?");
  for (const row of affected) {
    const pair = previous === row.outcome ? row.outcome : null;
    update.run(pair === "validated" ? "active" : pair === "failed" ? "demoted" : null, row.seq);
    previous = row.outcome;
  }
}

export function readTemplateLifecycle(
  db: Database.Database,
  ref: string,
  hash: string,
  meta: Readonly<Record<string, unknown>>,
) {
  return db.transaction(() => {
    const last = db
      .prepare(
        `
      SELECT transition FROM workflow_template_uses INDEXED BY idx_wtu_decision
      WHERE template_ref=? AND template_hash=? AND transition IS NOT NULL
      ORDER BY seq DESC LIMIT 1`,
      )
      .pluck()
      .get(ref, hash) as Transition | undefined;
    const tail = db
      .prepare(
        `
      SELECT outcome FROM workflow_template_uses
      WHERE template_ref=? AND template_hash=? ORDER BY seq DESC LIMIT 2`,
      )
      .pluck()
      .all(ref, hash) as Outcome[];
    return lifecycleFromEvidence(meta, last, tail);
  })();
}
