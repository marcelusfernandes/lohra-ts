// Issue #103: `src/commands/workflow.ts` had zero coverage
// (`grep -rln runWorkflowCommand tests` was empty) before this file. Covers
// the single-process behaviors the cross-process suite
// (`tests/workflow-cross-process.test.ts`) does not exercise: the empty and
// not-found messages, `watch`'s "needs a run id" refusal, `--last`, and the
// `limit` clamp (`workflow.ts:83`). No worker, no killed process — plain
// `WorkflowRepository` rows written directly (`requireUnleased: true`, no
// lock/fence machinery needed for a read-only command under test).
//
// Issue #245: `render` shows the pause reason and `watch` prints the
// matching retry hint on stderr when it ends on `paused` — the reason and
// hint constants both live in `src/workflow/service.ts` (durable-run
// surface); this file only asserts the CLI wiring.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { runWorkflowCommand } from "../src/commands/workflow.js";
import {
  AuditRepository,
  NoticesRepository,
  openStateDatabase,
  StateError,
  WorkflowRepository,
  type StateConnection,
} from "../src/state/index.js";
import {
  CHECKPOINT_HINT,
  CHECKPOINT_PAUSE,
  QUOTA_PAUSE,
  STALE_HINT,
  TOKEN_BUDGET_HINT,
  TOKEN_BUDGET_PAUSE,
  USER_PAUSE,
  USER_PAUSE_HINT,
} from "../src/workflow/service.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tmpDatabase(): StateConnection & { readonly databasePath: string } {
  const root = mkdtempSync(join(tmpdir(), "lohra-t103-workflow-command-"));
  roots.push(root);
  const databasePath = join(root, "state.db");
  return { ...openStateDatabase(databasePath), databasePath };
}

function insertRun(
  connection: StateConnection,
  runId: string,
  status: string,
  updatedAt = 0,
  options: { readonly pauseReason?: string | null; readonly tokenBudget?: number | null } = {},
): void {
  new WorkflowRepository(connection.database).putRunState(runId, {
    name: `run-${runId}`,
    owner: null,
    status,
    pauseReason: options.pauseReason ?? null,
    pausePayloadJson: null,
    specJson: null,
    argsJson: null,
    tokenBudget: options.tokenBudget ?? null,
    tainted: false,
    progressJson: null,
    auditSegmentId: null,
    updatedAt,
    fence: null,
    holder: null,
    now: updatedAt,
    requireUnleased: true,
  });
}

// Direct SQL, not `putRunSpend`: that write requires a lease/fence this
// read-only command's tests never take (#245).
function insertSpend(
  connection: StateConnection,
  runId: string,
  tokensIn: number,
  tokensOut: number,
): void {
  connection.database
    .prepare(
      `INSERT INTO workflow_run_spend
       (run_id, token_budget, tokens_in, tokens_out, cache_read_tokens,
        cache_write_tokens, reasoning_tokens, updated_at)
       VALUES (?, NULL, ?, ?, 0, 0, 0, 0)`,
    )
    .run(runId, tokensIn, tokensOut);
}

interface Captured {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function run(
  options: Omit<Parameters<typeof runWorkflowCommand>[0], "stdout" | "stderr">,
): Promise<Captured> {
  let stdout = "";
  let stderr = "";
  const code = await runWorkflowCommand({
    ...options,
    stdout: (value) => {
      stdout += value;
    },
    stderr: (value) => {
      stderr += value;
    },
  });
  return { code, stdout, stderr };
}

describe("workflow progress and spend (#1113)", () => {
  const id = "abcd1234".repeat(4);
  const planned = JSON.stringify({ done: 1, total: 2 });

  it.each(["list", "watch"] as const)(
    "%s distinguishes a pending plan and a zero seed from final zero",
    async (action) => {
      const connection = tmpDatabase();
      const { databasePath, database } = connection;
      const read = () => run({ action, databasePath, args: { run_id: id } });
      try {
        insertRun(connection, id, "running", 1, { tokenBudget: 900 });
        const initial = await read();
        expect(initial.code).toBe(0);
        expect(initial.stdout).toContain(
          id + "  running (stale)  nodes pending  tokens pending (budget 900)",
        );
        expect(initial.stdout).not.toContain("0/0 nodes");
        expect(new WorkflowRepository(database).getRunSpend(id)).toBeNull();

        // The launch seeds the ledger before the leaves run. It is still zero after
        // the first leaf, until the stretch settles.
        insertSpend(connection, id, 0, 0);
        database
          .prepare("UPDATE workflow_run_state SET progress_json=? WHERE run_id=?")
          .run(planned, id);
        const active = await read();
        expect(active.stdout).toContain("1/2 nodes  tokens pending (budget 900)");
        expect(active.stdout).not.toContain("0/900 tok");
        if (action === "watch") expect(active.stderr).toBe(STALE_HINT + "\n");

        database
          .prepare(
            "UPDATE workflow_run_state SET status='complete', progress_json=? WHERE run_id=?",
          )
          .run(JSON.stringify({ done: 2, total: 2 }), id);
        const settled = await read();
        expect(settled.stdout).toContain("complete  2/2 nodes  0/900 tok  run-");
        expect(settled.stdout).not.toMatch(/partial|pending/u);
      } finally {
        connection.close();
      }
    },
  );

  it.each(["list", "watch"] as const)(
    "%s marks carried spend partial on resume and keeps the budget warning",
    async (action) => {
      const connection = tmpDatabase();
      const { databasePath, database } = connection;
      const read = () => run({ action, databasePath, args: { run_id: id } });
      try {
        insertRun(connection, id, "paused", 1, { pauseReason: CHECKPOINT_PAUSE, tokenBudget: 100 });
        insertSpend(connection, id, 95, 15);
        const paused = await read();
        expect(paused.stdout).toContain("paused (" + CHECKPOINT_PAUSE + ")");
        expect(paused.stdout).toContain("110/100 tok (+10 over)");
        if (action === "watch") expect(paused.stderr).toBe(CHECKPOINT_HINT + "\n");

        database
          .prepare(
            "UPDATE workflow_run_state SET status='running',pause_reason=NULL,progress_json=? WHERE run_id=?",
          )
          .run(planned, id);
        const resumed = await read();
        expect(resumed.stdout).toContain("1/2 nodes  partial 110/100 tok (+10 over)");
        expect(new WorkflowRepository(database).getRunSpend(id)).toMatchObject({
          tokens_in: 95n,
          tokens_out: 15n,
        });
        database.prepare("UPDATE workflow_run_state SET status='failed' WHERE run_id=?").run(id);
        const failed = await read();
        expect(failed.stdout).toContain("1/2 nodes  110/100 tok (+10 over)");
      } finally {
        connection.close();
      }
    },
  );

  it("watch polls a leased run until its final nonzero spend replaces the pending seed", async () => {
    const connection = tmpDatabase();
    const { databasePath, database } = connection;
    try {
      insertRun(connection, id, "running");
      insertSpend(connection, id, 0, 0);
      database
        .prepare(
          "INSERT INTO workflow_run_locks (run_id,holder,acquired_at,expires_at) VALUES (?, 'worker', 0, 2)",
        )
        .run(id);
      database
        .prepare("UPDATE workflow_run_state SET progress_json=? WHERE run_id=?")
        .run(planned, id);
      const result = await run({
        action: "watch",
        args: { run_id: id },
        databasePath,
        now: () => 1,
        sleep: () => {
          database
            .prepare(
              "UPDATE workflow_run_state SET status='complete',progress_json=? WHERE run_id=?",
            )
            .run(JSON.stringify({ done: 2, total: 2 }), id);
          database
            .prepare("UPDATE workflow_run_spend SET tokens_in=10,tokens_out=5 WHERE run_id=?")
            .run(id);
          return Promise.resolve();
        },
      });
      expect(result).toEqual({
        code: 0,
        stderr: "",
        stdout:
          id +
          "  running  1/2 nodes  tokens pending  run-" +
          id +
          "\n" +
          id +
          "  complete  2/2 nodes  15 tok  run-" +
          id +
          "\n",
      });
    } finally {
      connection.close();
    }
  });

  it("does not infer a zero for a terminal row missing both snapshots", async () => {
    const connection = tmpDatabase();
    try {
      insertRun(connection, id, "complete");
      const result = await run({ action: "list", databasePath: connection.databasePath, args: {} });
      expect(result.stdout).toContain("nodes unavailable  tokens unavailable");
    } finally {
      connection.close();
    }
  });
});

describe("workflow list with invalid recorded spend (#1439)", () => {
  it.each([
    { invalidUpdatedAt: 1, tokensIn: 50, tokensOut: -40 },
    { invalidUpdatedAt: 3, tokensIn: 50, tokensOut: -40 },
    { invalidUpdatedAt: 3, tokensIn: 50, tokensOut: Number.MAX_SAFE_INTEGER + 1 },
    { invalidUpdatedAt: 1, tokensIn: Number.MAX_SAFE_INTEGER, tokensOut: 2 },
    { invalidUpdatedAt: 3, tokensIn: Number.MAX_SAFE_INTEGER, tokensOut: 2 },
  ])(
    "keeps both rows with invalid spend $tokensIn + $tokensOut at timestamp $invalidUpdatedAt",
    async ({ invalidUpdatedAt, tokensIn, tokensOut }) => {
      const connection = tmpDatabase();
      const { database, databasePath } = connection;
      try {
        insertRun(connection, "healthy", "complete", 2, { tokenBudget: 100 });
        insertRun(connection, "legacy", "complete", invalidUpdatedAt, { tokenBudget: 100 });
        insertSpend(connection, "healthy", 33, 10);
        insertSpend(connection, "legacy", tokensIn, tokensOut);
        const snapshot = () => ({
          runs: database.prepare("SELECT * FROM workflow_run_state ORDER BY run_id").all(),
          spend: database.prepare("SELECT * FROM workflow_run_spend ORDER BY run_id").all(),
        });
        const before = snapshot();
        const result = await run({ action: "list", databasePath, args: {} });
        const healthy = "healthy  complete  nodes unavailable  43/100 tok  run-healthy";
        const legacy =
          "legacy  complete  nodes unavailable  tokens unavailable (invalid spend)  run-legacy";
        const lines = invalidUpdatedAt === 1 ? [healthy, legacy] : [legacy, healthy];

        expect(result).toEqual({ code: 0, stdout: `${lines.join("\n")}\n`, stderr: "" });
        expect(snapshot()).toEqual(before);
      } finally {
        connection.close();
      }
    },
  );

  it("displays the maximum safe total exactly", async () => {
    const connection = tmpDatabase();
    const maximum = Number.MAX_SAFE_INTEGER;
    try {
      insertRun(connection, "legacy", "complete", 1, { tokenBudget: maximum });
      insertSpend(connection, "legacy", maximum - 2, 2);
      const result = await run({ action: "list", databasePath: connection.databasePath, args: {} });
      expect(result).toEqual({
        code: 0,
        stderr: "",
        stdout: `legacy  complete  nodes unavailable  ${String(maximum)}/${String(maximum)} tok  run-legacy\n`,
      });
    } finally {
      connection.close();
    }
  });

  it("still propagates unrelated spend read failures from list", async () => {
    const connection = tmpDatabase();
    const error = new StateError("SQLITE_BUSY", "database is locked");
    const spend = vi.spyOn(WorkflowRepository.prototype, "getRunSpend");
    try {
      insertRun(connection, "legacy", "complete");
      spend.mockImplementationOnce(() => {
        throw error;
      });
      await expect(
        run({ action: "list", databasePath: connection.databasePath, args: {} }),
      ).rejects.toBe(error);
    } finally {
      spend.mockRestore();
      connection.close();
    }
  });

  it("still refuses invalid recorded spend in watch", async () => {
    const connection = tmpDatabase();
    try {
      insertRun(connection, "legacy", "complete");
      insertSpend(connection, "legacy", 50, -40);
      await expect(
        run({ action: "watch", databasePath: connection.databasePath, args: { run_id: "legacy" } }),
      ).rejects.toMatchObject({ code: "SQLITE_WORKFLOW_COST_INVALID" });
    } finally {
      connection.close();
    }
  });
});

describe("runWorkflowCommand (issue #103)", () => {
  it('prints "no workflow runs" for list against an empty database', async () => {
    const connection = tmpDatabase();
    try {
      const result = await run({ action: "list", databasePath: connection.databasePath, args: {} });
      expect(result).toEqual({ code: 0, stdout: "no workflow runs\n", stderr: "" });
    } finally {
      connection.close();
    }
  });

  it("copies each full ID from list to audit even when two runs share a prefix (#1047)", async () => {
    const connection = tmpDatabase();
    const { database, databasePath } = connection;
    const first = "12345678" + "a".repeat(24);
    const second = "12345678" + "b".repeat(24);
    const snapshot = () => ({
      runs: database.prepare("SELECT * FROM workflow_run_state ORDER BY run_id").all(),
      events: database.prepare("SELECT * FROM workflow_audit_events ORDER BY run_id, seq").all(),
      locks: database.prepare("SELECT * FROM workflow_run_locks").all(),
    });
    try {
      const audit = new AuditRepository(database);
      for (const [i, id] of [first, second].entries()) {
        insertRun(connection, id, "complete", i + 1);
        audit.append(id, { event_type: "leaf.started", node_id: "node-" + String(i) });
      }
      const before = snapshot();
      const list = await run({ action: "list", databasePath, args: {} });
      expect(list.code).toBe(0);
      const ids = list.stdout
        .trim()
        .split("\n")
        .map((line) => line.split(/\s+/u)[0]);
      expect(ids).toHaveLength(2);
      for (const [i, runId] of ids.entries()) {
        const page = await run({ action: "audit", databasePath, args: { run_id: runId } });
        expect(page.code).toBe(0);
        expect(JSON.parse(page.stdout)).toMatchObject({
          availability: "available",
          run_id: i === 0 ? second : first,
          events: [{ identity: { node_path: [i === 0 ? "node-1" : "node-0"] } }],
        });
      }
      expect(ids).toEqual([second, first]);
      expect(snapshot()).toEqual(before);
    } finally {
      connection.close();
    }
  });

  it("reports missing, abbreviated and other-profile IDs as not recorded (#1047)", async () => {
    const local = tmpDatabase();
    const other = tmpDatabase();
    try {
      const foreignId = "c".repeat(32);
      new AuditRepository(other.database).append(foreignId, { event_type: "leaf.started" });
      const audit = new AuditRepository(local.database);
      for (const id of ["deadbeef1", "deadbeef2"]) audit.append(id, { event_type: "leaf.started" });
      for (const id of ["deadbeef", "unknown", foreignId]) {
        const page = await run({
          action: "audit",
          databasePath: local.databasePath,
          args: { run_id: id },
        });
        expect(page.code).toBe(0);
        expect(JSON.parse(page.stdout)).toMatchObject({
          availability: "unavailable",
          events: [],
          integrity: { notices: [{ data: { reason: "not_recorded" } }] },
        });
      }
    } finally {
      other.close();
      local.close();
    }
  });

  it("refuses watch with no run id and no --last", async () => {
    const connection = tmpDatabase();
    try {
      const result = await run({
        action: "watch",
        databasePath: connection.databasePath,
        args: {},
      });
      expect(result).toEqual({
        code: 2,
        stdout: "",
        stderr: "watch needs a run id (or --last)\n",
      });
    } finally {
      connection.close();
    }
  });

  it("reports a not-found run id for watch", async () => {
    const connection = tmpDatabase();
    try {
      const result = await run({
        action: "watch",
        databasePath: connection.databasePath,
        args: { run_id: "does-not-exist" },
      });
      expect(result).toEqual({
        code: 1,
        stdout: "",
        stderr: "no workflow run 'does-not-exist'\n",
      });
    } finally {
      connection.close();
    }
  });

  it("--last resolves to the most recently updated run and watch returns once it is terminal", async () => {
    const connection = tmpDatabase();
    try {
      insertRun(connection, "older", "complete", 1);
      insertRun(connection, "newest-run-id", "complete", 2);
      const result = await run({
        action: "watch",
        databasePath: connection.databasePath,
        args: { last: true },
      });
      expect(result.code).toBe(0);
      expect(result.stdout.split(" ")[0]).toBe("newest-run-id");
      expect(result.stdout).not.toContain("older");
    } finally {
      connection.close();
    }
  });

  it("clamps a negative limit to 0, hiding every run that otherwise exists", async () => {
    const connection = tmpDatabase();
    try {
      insertRun(connection, "one", "complete", 1);
      insertRun(connection, "two", "complete", 2);
      const result = await run({
        action: "list",
        databasePath: connection.databasePath,
        args: { limit: -5 },
      });
      // Math.min(100, Math.max(0, -5)) === 0 (workflow.ts:83): a limit of 0
      // rows is indistinguishable, at this layer, from no runs at all.
      expect(result).toEqual({ code: 0, stdout: "no workflow runs\n", stderr: "" });
    } finally {
      connection.close();
    }
  });

  it("clamps an oversized limit to 100 without erroring, even with fewer rows than that", async () => {
    const connection = tmpDatabase();
    try {
      insertRun(connection, "one", "complete", 1);
      insertRun(connection, "two", "complete", 2);
      const result = await run({
        action: "list",
        databasePath: connection.databasePath,
        args: { limit: 5_000 },
      });
      expect(result.code).toBe(0);
      expect(result.stdout.trim().split("\n")).toHaveLength(2);
    } finally {
      connection.close();
    }
  });

  describe("pause reason and resume hint (#245)", () => {
    it.each([[CHECKPOINT_PAUSE], [TOKEN_BUDGET_PAUSE], [USER_PAUSE], [QUOTA_PAUSE]])(
      "list shows '(%s)' for a run paused with that reason",
      async (pauseReason) => {
        const connection = tmpDatabase();
        try {
          insertRun(connection, "run", "paused", 1, { pauseReason });
          const result = await run({
            action: "list",
            databasePath: connection.databasePath,
            args: {},
          });
          expect(result.code).toBe(0);
          expect(result.stdout).toContain(`paused (${pauseReason})`);
        } finally {
          connection.close();
        }
      },
    );

    it("list does not show a pause suffix for a run that is not paused", async () => {
      const connection = tmpDatabase();
      try {
        // "complete", not "running": a running row with no lock is (stale)
        // (unrelated to #245), which would also match `toContain("(")`.
        insertRun(connection, "run", "complete", 1);
        const result = await run({
          action: "list",
          databasePath: connection.databasePath,
          args: {},
        });
        expect(result.stdout).not.toContain("(");
      } finally {
        connection.close();
      }
    });

    it("list shows '+N over' when spent tokens exceed the token budget", async () => {
      const connection = tmpDatabase();
      try {
        insertRun(connection, "run", "running", 1, { tokenBudget: 1_000 });
        insertSpend(connection, "run", 700, 400);
        const result = await run({
          action: "list",
          databasePath: connection.databasePath,
          args: {},
        });
        expect(result.stdout).toContain("1100/1000 tok (+100 over)");
      } finally {
        connection.close();
      }
    });

    it("list shows no overage suffix when spent tokens equal the token budget exactly", async () => {
      // Pins strict `>` (AC: "gasto > token_budget"): a `>=` mutant would
      // also show "over" here, at the boundary.
      const connection = tmpDatabase();
      try {
        insertRun(connection, "run", "running", 1, { tokenBudget: 1_000 });
        insertSpend(connection, "run", 600, 400);
        const result = await run({
          action: "list",
          databasePath: connection.databasePath,
          args: {},
        });
        expect(result.stdout).toContain("1000/1000 tok");
        expect(result.stdout).not.toContain("over");
      } finally {
        connection.close();
      }
    });

    it("list shows no overage suffix when spent tokens are within budget", async () => {
      const connection = tmpDatabase();
      try {
        insertRun(connection, "run", "running", 1, { tokenBudget: 1_000 });
        insertSpend(connection, "run", 300, 200);
        const result = await run({
          action: "list",
          databasePath: connection.databasePath,
          args: {},
        });
        expect(result.stdout).toContain("500/1000 tok");
        expect(result.stdout).not.toContain("over");
      } finally {
        connection.close();
      }
    });

    it("watch prints the checkpoint hint on stderr when it ends paused at a checkpoint", async () => {
      const connection = tmpDatabase();
      try {
        insertRun(connection, "run", "paused", 1, { pauseReason: CHECKPOINT_PAUSE });
        const result = await run({
          action: "watch",
          databasePath: connection.databasePath,
          args: { run_id: "run" },
        });
        expect(result.code).toBe(0);
        expect(result.stderr).toBe(`${CHECKPOINT_HINT}\n`);
      } finally {
        connection.close();
      }
    });

    it("watch prints the token-budget hint on stderr when it ends paused for budget", async () => {
      const connection = tmpDatabase();
      try {
        insertRun(connection, "run", "paused", 1, { pauseReason: TOKEN_BUDGET_PAUSE });
        const result = await run({
          action: "watch",
          databasePath: connection.databasePath,
          args: { run_id: "run" },
        });
        expect(result.stderr).toBe(`${TOKEN_BUDGET_HINT}\n`);
      } finally {
        connection.close();
      }
    });

    it("watch prints the user-pause hint on stderr when it ends paused by request", async () => {
      const connection = tmpDatabase();
      try {
        insertRun(connection, "run", "paused", 1, { pauseReason: USER_PAUSE });
        const result = await run({
          action: "watch",
          databasePath: connection.databasePath,
          args: { run_id: "run" },
        });
        expect(result.stderr).toBe(`${USER_PAUSE_HINT}\n`);
      } finally {
        connection.close();
      }
    });

    it("watch prints nothing on stderr when it ends paused for quota (auto-resume, no hint)", async () => {
      const connection = tmpDatabase();
      try {
        insertRun(connection, "run", "paused", 1, { pauseReason: QUOTA_PAUSE });
        const result = await run({
          action: "watch",
          databasePath: connection.databasePath,
          args: { run_id: "run" },
        });
        expect(result.code).toBe(0);
        expect(result.stderr).toBe("");
      } finally {
        connection.close();
      }
    });
  });

  // Issue #275: the command used to keep its own copy of this hint's text,
  // drifted from service.ts's STALE_HINT (same idea a stale run's caller
  // sees from `run_workflow`). One constant, one wording.
  it("watch prints service.ts's STALE_HINT on stderr for a stale run, not a local copy", async () => {
    const connection = tmpDatabase();
    try {
      insertRun(connection, "run", "running", 1);
      const result = await run({
        action: "watch",
        databasePath: connection.databasePath,
        args: { run_id: "run" },
      });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe(`${STALE_HINT}\n`);
    } finally {
      connection.close();
    }
  });
});

// Issue #652 (veredito PR #635, item 15a): the operator's CLI keeps its
// pre-#589 "omitted lists everything" contract — `workflow.ts:181` passes
// `includeSessions: true` even though `NoticesRepository.list`'s own
// default now excludes `session:*` for the model-facing tool
// (`tests/workflow-notices-tool.test.ts`).
describe("runWorkflowCommand notices action — includeSessions (issue #652)", () => {
  it("lists session:* notices for the operator, unlike the model-facing tool", async () => {
    const connection = tmpDatabase();
    try {
      const notices = new NoticesRepository(connection.database);
      notices.append("global", { kind: "unknown", message: "global one" });
      notices.append("session:chat-1", { kind: "unknown", message: "session one for operator" });

      const result = await run({
        action: "notices",
        databasePath: connection.databasePath,
        args: { json: true },
      });
      expect(result.code).toBe(0);
      const page = JSON.parse(result.stdout) as {
        readonly notices: readonly { message: string }[];
      };
      expect(page.notices.map((notice) => notice.message).sort()).toEqual(
        ["global one", "session one for operator"].sort(),
      );
    } finally {
      connection.close();
    }
  });
});
