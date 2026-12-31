import { lstatSync } from "node:fs";

import Database from "better-sqlite3";

import { validSessionId } from "../learn/inbox.js";
import { stringifyJsonPreservingNumbers } from "../serialization/json-numbers.js";
import { stateDatabasePath } from "../state/connection.js";

const limit = 100;

interface Entry {
  readonly session_id: string;
  readonly active: boolean;
}

interface Row {
  readonly session_id: unknown;
  readonly pid: unknown;
  readonly valid: bigint;
}

class InvalidState extends Error {}

// Match ChatEffects' takeover rule. A PID may have been reused, and an
// inconclusive probe (including EPERM) never demonstrates a dead owner.
function mayBeActive(pid: unknown): boolean {
  if (pid === null) return false;
  if (typeof pid !== "bigint" || pid <= 0n || pid > 2147483647n) throw new InvalidState();
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

function inspect(db: Database.Database): readonly Entry[] {
  const kind = db
    .prepare(
      "SELECT type FROM pragma_table_list WHERE schema = 'main' AND name = 'chat_effects' COLLATE NOCASE",
    )
    .pluck()
    .get();
  if (kind === undefined) return [];
  if (kind !== "table") throw new InvalidState();

  // Don't fetch the receipt or the confirmation/owner IDs into JS, even
  // for invalid rows. Inspect only the metadata needed for this listing.
  const rows = db
    .prepare(
      `
    SELECT CASE WHEN typeof(session_id) = 'text' AND octet_length(session_id) BETWEEN 1 AND 128
                THEN session_id END AS session_id,
           CASE WHEN typeof(pid) = 'integer' THEN pid END AS pid,
           (typeof(pending) = 'text' AND length(trim(pending)) > 0
            AND pending <> session_id
            AND ((holder IS NULL AND pid IS NULL) OR
                 (typeof(holder) = 'text' AND length(trim(holder)) > 0
                  AND typeof(pid) = 'integer'))) AS valid
    FROM main.chat_effects
    WHERE pending IS NOT NULL
    ORDER BY chat_effects.session_id
    LIMIT ?
  `,
    )
    .all(limit + 1) as Row[];

  return rows.map(({ session_id, pid, valid }) => {
    if (valid !== 1n || typeof session_id !== "string" || !validSessionId(session_id))
      throw new InvalidState();
    return { session_id, active: mayBeActive(pid) };
  });
}

function read(path: string): readonly Entry[] {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return [];
  if (!file.isFile() || file.size === 0) throw new InvalidState();

  // SQLite must see the live WAL, including commits that survived SIGKILL
  // but haven't reached state.db. Never use immutable=1 or the migrating
  // state opener. Schema detection and the listing share one read snapshot.
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    db.defaultSafeIntegers(true);
    db.pragma("trusted_schema = OFF");
    return db.transaction(() => inspect(db)).deferred();
  } finally {
    db.close();
  }
}

function render(entries: readonly Entry[], truncated: boolean): string {
  if (!entries.length) return "No pending effects.\n";
  const lines = entries.map(
    ({ session_id, active }) =>
      session_id + "\t" + (active ? "owner may be active" : "no active owner detected"),
  );
  if (truncated) lines.push("List truncated.");
  return lines.join("\n") + "\n";
}

export function pendingEffects(
  environment: Readonly<Record<string, string>>,
  json: boolean,
): { readonly code: 0 | 2; readonly output: string } {
  let entries: readonly Entry[];
  try {
    entries = read(stateDatabasePath(environment));
  } catch (cause) {
    // SQLite and OS messages may contain arbitrary schema text or paths.
    const error =
      cause instanceof InvalidState
        ? "PENDING_EFFECTS_INVALID_STATE"
        : "PENDING_EFFECTS_READ_FAILED";
    return {
      code: 2,
      output: json ? stringifyJsonPreservingNumbers({ error }) + "\n" : error + "\n",
    };
  }
  const pending_effects = entries.slice(0, limit);
  const truncated = entries.length > limit;
  return {
    code: 0,
    output: json
      ? stringifyJsonPreservingNumbers({ pending_effects, truncated }) + "\n"
      : render(pending_effects, truncated),
  };
}
