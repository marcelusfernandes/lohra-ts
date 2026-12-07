import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { openStateDatabase, WorkflowRepository } from "../src/state/index.js";
import { readTemplateStats } from "../src/workflow/template-stats.js";

const validated = JSON.stringify({ delivery_status: "validated" });
const failed = JSON.stringify({ delivery_status: "failed" });

it("counts only explicit delivery verdicts on finished runs, keeping legacy and invalid JSON", () => {
  const root = mkdtempSync(join(tmpdir(), "lohra-delivery-score-"));
  const connection = openStateDatabase(join(root, "state.db"));
  try {
    const insert = connection.database.prepare(
      "INSERT INTO workflow_run_state (run_id, template_ref, template_hash, status, pause_payload_json, updated_at) VALUES (?, ?, ?, ?, ?, 1)",
    );
    insert.run("ok", "demo", "a", "complete", validated);
    insert.run("legacy", "demo", "a", "complete", null);
    insert.run("before", "demo", "a", "complete", "{}");
    insert.run("corrupt", "demo", "a", "complete", '{"delivery_status":"validated"');
    insert.run("future", "demo", "a", "complete", '{"delivery_status":"future"}');
    insert.run("failed", "demo", "a", "failed", failed);
    insert.run("execution-only", "demo", "a", "failed", null);
    insert.run("stale", "demo", "a", "failed", validated);
    insert.run("paused", "demo", null, "paused", failed);
    insert.run("cancelled", "demo", null, "cancelled", validated);
    insert.run("running", "demo", null, "running", failed);
    insert.run("unknown", "demo", null, "unknown", failed);
    insert.run("inline", null, "a", "complete", validated);
    const repo = new WorkflowRepository(connection.database);
    const scores = readTemplateStats(repo);
    expect(scores.byRef.size).toBe(1);
    expect(scores.byRef.get("demo")).toMatchObject({
      runs: 12,
      complete: 5,
      failed: 3,
      other: 1,
      delivery: { validated: 1, failed: 1, unverified: 10 },
    });
    expect(scores.revisions.get("demo")).toMatchObject([
      {
        template_hash: null,
        stats: { runs: 4, delivery: { validated: 0, failed: 0, unverified: 4 } },
      },
      {
        template_hash: "a",
        stats: { runs: 8, delivery: { validated: 1, failed: 1, unverified: 6 } },
      },
    ]);
    // Verdicts within one execution status must never consume extra rows of the cap.
    const limited = readTemplateStats(repo, 2);
    expect(limited.truncated).toBe(true);
    expect(limited.byRef.get("demo")).toMatchObject({
      runs: 6,
      cancelled: 1,
      complete: 5,
      delivery: { validated: 1, failed: 0, unverified: 5 },
    });
  } finally {
    connection.close();
    rmSync(root, { recursive: true, force: true });
  }
});
