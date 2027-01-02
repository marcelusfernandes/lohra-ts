import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { StateError } from "../src/state/errors.js";
import { openStateDatabase, stateDatabasePath } from "../src/state/index.js";

const roots: string[] = [];

function temporaryPath(name = "state.db"): string {
  const root = mkdtempSync(join(tmpdir(), "lohra-state-schema-"));
  roots.push(root);
  return join(root, name);
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
});

describe("state schema and connection", () => {
  it("creates the contractual schema, metadata, indices, trigger, and pragmas", () => {
    const connection = openStateDatabase(temporaryPath());
    const { database } = connection;
    const tables = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .pluck()
      .all() as string[];
    const indices = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name")
      .pluck()
      .all() as string[];
    const triggers = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
      .pluck()
      .all() as string[];

    expect(tables).toHaveLength(37);
    expect(tables).toContain("chat_supervision_attempts");
    expect(tables).toContain("workflow_review_accounts");
    expect(tables).toContain("workflow_review_reservations");
    expect(tables).toContain("capacity_control");
    expect(tables).toContain("capacity_producers");
    expect(tables).toContain("activity_clock");
    expect(tables).toContain("activity_events");
    expect(tables).toContain("activity_origins");
    expect(tables).toContain("activity_state");
    expect(tables).toContain("capacity_profile");
    expect(tables).toContain("capacity_operations");
    expect(tables).toContain("chat_effects");
    expect(database.pragma("table_info(chat_effects)")).toContainEqual(
      expect.objectContaining({ name: "session_id", pk: 1n }),
    );
    expect(indices).toHaveLength(38);
    expect(indices).toContain("sqlite_autoindex_chat_supervision_attempts_1");
    expect(indices).toContain("sqlite_autoindex_capacity_producers_1");
    expect(indices).toContain("sqlite_autoindex_activity_events_1");
    expect(indices).toContain("sqlite_autoindex_activity_origins_1");
    expect(indices).toContain("sqlite_autoindex_activity_state_1");
    expect(indices).toContain("sqlite_autoindex_capacity_operations_1");
    expect(indices).toContain("sqlite_autoindex_capacity_operations_2");
    expect(indices).toContain("sqlite_autoindex_chat_effects_1");
    expect(indices.filter((name) => !name.startsWith("sqlite_autoindex_"))).toEqual([
      "idx_messages_session",
      "idx_sessions_parent",
      "idx_sessions_started",
      "idx_wae_started_child",
      "idx_wae_started_segment",
      "idx_was_updated",
      "idx_wnc_content",
      "idx_wnc_run",
      "idx_wrs_paused_receipt_session",
      "idx_wrs_updated",
      "idx_wtu_decision",
      "idx_wtu_revision",
    ]);
    expect(triggers).toEqual(["messages_fts_ai"]);

    const meta = database
      .prepare("SELECT key, value, typeof(value) AS value_type FROM state_meta")
      .get();
    expect(meta).toEqual({ key: "schema_version", value: "1", value_type: "text" });
    expect(database.pragma("user_version", { simple: true })).toBe(0n);
    expect(database.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(database.pragma("page_size", { simple: true })).toBe(4096n);
    expect(database.pragma("encoding", { simple: true })).toBe("UTF-8");
    expect(database.pragma("quick_check", { simple: true })).toBe("ok");

    expect(() =>
      database
        .prepare("INSERT INTO sessions (id,source,parent_session_id,started_at) VALUES (?,?,?,?)")
        .run("fk-child", "cli", "missing-parent", 1),
    ).not.toThrow();

    const sessionInfo = database.pragma("table_info(sessions)") as Record<string, unknown>[];
    expect(sessionInfo.find((column) => column.name === "priced_call_count")).toMatchObject({
      type: "INTEGER",
      notnull: 0n,
      dflt_value: null,
    });
    connection.close();
  });

  it("creates an empty strict decision table with the profile, session and task as its key", () => {
    const connection = openStateDatabase(temporaryPath());
    try {
      const { database } = connection;
      expect(database.pragma("table_list(chat_supervision_decisions)")).toEqual([
        expect.objectContaining({ schema: "main", type: "table", strict: 1n }),
      ]);
      expect(database.pragma("index_list(chat_supervision_decisions)")).toEqual([
        expect.objectContaining({
          name: "sqlite_autoindex_chat_supervision_decisions_1",
          unique: 1n,
          origin: "pk",
        }),
      ]);
      expect(
        database
          .prepare(
            "SELECT name FROM pragma_index_info('sqlite_autoindex_chat_supervision_decisions_1') ORDER BY seqno",
          )
          .pluck()
          .all(),
      ).toEqual(["profile_id", "session_id", "task_id"]);
      expect(
        database.prepare("SELECT count(*) FROM chat_supervision_decisions").pluck().get(),
      ).toBe(0n);
    } finally {
      connection.close();
    }
  });

  it("creates an empty strict supervision attempt ledger with a compound task key", () => {
    const connection = openStateDatabase(temporaryPath());
    try {
      const { database } = connection;
      expect(database.pragma("table_list(chat_supervision_attempts)")).toEqual([
        expect.objectContaining({ schema: "main", type: "table", strict: 1n }),
      ]);
      expect(database.pragma("index_list(chat_supervision_attempts)")).toEqual([
        expect.objectContaining({
          name: "sqlite_autoindex_chat_supervision_attempts_1",
          unique: 1n,
          origin: "pk",
        }),
      ]);
      expect(
        database
          .prepare(
            "SELECT name FROM pragma_index_info('sqlite_autoindex_chat_supervision_attempts_1') ORDER BY seqno",
          )
          .pluck()
          .all(),
      ).toEqual(["profile_id", "session_id", "task_id", "id"]);
      expect(database.prepare("SELECT count(*) FROM chat_supervision_attempts").pluck().get()).toBe(
        0n,
      );
    } finally {
      connection.close();
    }
  });

  it("is idempotent and preserves the historical ALTER shape", () => {
    const path = temporaryPath();
    openStateDatabase(path).close();
    const reopened = openStateDatabase(path);
    const sql = reopened.database
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
      .pluck()
      .get() as string;
    expect(sql).toContain("archived INTEGER NOT NULL DEFAULT 0, priced_call_count INTEGER");
    reopened.close();
  });

  it("adds review accounting to a legacy database without touching workflow spend", () => {
    const path = temporaryPath();
    const old = new Database(path);
    old.exec(`
      CREATE TABLE workflow_run_spend (
        run_id TEXT PRIMARY KEY, token_budget INTEGER, tokens_in INTEGER NOT NULL,
        tokens_out INTEGER NOT NULL, updated_at REAL NOT NULL
      );
      INSERT INTO workflow_run_spend VALUES ('existing', 60, 9, 3, 1);
    `);
    old.close();
    const connection = openStateDatabase(path);
    const rows = connection.database.prepare("SELECT * FROM workflow_run_spend").all();
    expect(rows).toEqual([
      {
        run_id: "existing",
        token_budget: 60n,
        tokens_in: 9n,
        tokens_out: 3n,
        updated_at: 1,
        cache_read_tokens: 0n,
        cache_write_tokens: 0n,
        reasoning_tokens: 0n,
      },
    ]);
    expect(connection.database.prepare("SELECT * FROM workflow_review_accounts").all()).toEqual([]);
    expect(connection.database.prepare("SELECT * FROM workflow_review_reservations").all()).toEqual(
      [],
    );
    connection.close();
  });

  it("reopens review accounts from before explicit reconciliation with no implicit credit", () => {
    const path = temporaryPath();
    const before = openStateDatabase(path);
    before.database.exec(`
      INSERT INTO workflow_review_accounts (
        run_id, task_id, deadline_ms, max_calls, max_rounds, max_in_flight,
        author_calls, author_rounds, author_tokens, author_cost,
        author_unmeasured, author_unpriced, workflow_tokens, workflow_opening_tokens
      ) VALUES ('run', 'task', 2000, 5, 5, 1, 1, 1, 30, 0, 0, 0, 50, 30);
      INSERT INTO workflow_review_reservations (
        run_id, task_id, id, fence, actor, rounds, sent, send_confirmed, measured_tokens
      ) VALUES ('run', 'task', 'attempt', 1, 'author', 1, 1, 1, 20);
      ALTER TABLE workflow_review_accounts DROP COLUMN shared_opening_tokens;
      ALTER TABLE workflow_review_reservations DROP COLUMN workflow_accounted_through;
    `);
    before.close();

    const after = openStateDatabase(path);
    expect(after.database.prepare("SELECT * FROM workflow_review_accounts").get()).toMatchObject({
      author_tokens: 30n,
      workflow_tokens: 50n,
      shared_opening_tokens: 0n,
    });
    expect(
      after.database.prepare("SELECT * FROM workflow_review_reservations").get(),
    ).toMatchObject({
      measured_tokens: 20n,
      workflow_accounted_through: null,
    });
    after.close();
  });

  it("exercises the explicit DELETE fallback and FTS-absent capability seams", () => {
    const calls: string[] = [];
    const connection = openStateDatabase(temporaryPath(), {
      ftsAvailable: false,
      journalMode: (_database, mode) => {
        calls.push(mode);
        return "delete";
      },
    });
    expect(calls).toEqual(["WAL", "DELETE"]);
    expect(connection.journalFallback).toBe(true);
    expect(connection.journalMode).toBe("delete");
    expect(connection.ftsEnabled).toBe(false);
    expect(
      connection.database
        .prepare("SELECT name FROM sqlite_master WHERE name = 'messages_fts'")
        .get(),
    ).toBeUndefined();
    connection.close();
  });

  it("resolves default, home override, and isolated profile database paths", () => {
    const environment = { HOME: "/tmp/u", LOCALAPPDATA: "/tmp/local" };
    const defaultBase =
      process.platform === "win32" ? join("/tmp/local", "lohra") : join("/tmp/u", ".lohra");
    expect(stateDatabasePath(environment)).toBe(join(defaultBase, "state.db"));
    expect(stateDatabasePath({ HOME: "/tmp/u" })).toBe(
      join("/tmp/u", process.platform === "win32" ? "lohra" : ".lohra", "state.db"),
    );
    expect(stateDatabasePath({ ...environment, LOHRA_PROFILE: "p1" })).toBe(
      join(defaultBase, "profiles", "p1", "state.db"),
    );
    expect(stateDatabasePath({ ...environment, LOHRA_HOME: "/tmp/base" })).toBe(
      join("/tmp/base", "state.db"),
    );
    expect(
      stateDatabasePath({ ...environment, LOHRA_HOME: "/tmp/base", LOHRA_PROFILE: "p1" }),
    ).toBe(join("/tmp/base", "profiles", "p1", "state.db"));
  });

  it("pins busy_timeout to 5000ms by default, hermetic to the host environment", () => {
    const connection = openStateDatabase(temporaryPath(), { environment: {} });
    expect(connection.database.pragma("busy_timeout", { simple: true })).toBe(5000n);
    connection.close();
  });

  it("honors LOHRA_SQLITE_BUSY_TIMEOUT_MS as a non-negative integer override", () => {
    const withOverride = openStateDatabase(temporaryPath(), {
      environment: { LOHRA_SQLITE_BUSY_TIMEOUT_MS: "250" },
    });
    expect(withOverride.database.pragma("busy_timeout", { simple: true })).toBe(250n);
    withOverride.close();

    const zero = openStateDatabase(temporaryPath(), {
      environment: { LOHRA_SQLITE_BUSY_TIMEOUT_MS: "0" },
    });
    expect(zero.database.pragma("busy_timeout", { simple: true })).toBe(0n);
    zero.close();
  });

  it.each(["-1", "abc", "1.5", " ", "1e3", ""])(
    "rejects LOHRA_SQLITE_BUSY_TIMEOUT_MS=%s with a named StateError at connection open",
    (raw) => {
      expect(() =>
        openStateDatabase(temporaryPath(), {
          environment: { LOHRA_SQLITE_BUSY_TIMEOUT_MS: raw },
        }),
      ).toThrow(StateError);
      try {
        openStateDatabase(temporaryPath(), {
          environment: { LOHRA_SQLITE_BUSY_TIMEOUT_MS: raw },
        });
      } catch (error) {
        expect(error).toBeInstanceOf(StateError);
        expect((error as StateError).code).toBe("SQLITE_BUSY_TIMEOUT_INVALID");
      }
    },
  );
});
