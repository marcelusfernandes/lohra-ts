import type { DatabaseSync } from "node:sqlite";
import type Database from "better-sqlite3";
import { parseJsonPreservingNumbers } from "../serialization/json-numbers.js";
import { ACTIVITY_EVENT_BYTES, storedActivity, type PublicActivity } from "../watch/activity.js";
import { schemaVersion } from "./schema.js";
import { safeInteger } from "./values.js";

interface Query {
  readonly now?: () => number;
  readonly session?: string;
  readonly after?: number;
  readonly limit?: number;
}
interface Snapshot {
  readonly generation: string;
  readonly position: number;
  readonly next: number;
  readonly more: boolean;
  readonly gap: boolean;
  readonly stateDropped: number;
  readonly state: readonly {
    readonly event: PublicActivity;
    readonly startedAtMs: number | null;
    readonly status: "open" | "ended" | "no_signal";
  }[];
  readonly events: readonly PublicActivity[];
}

interface EventRow {
  position: bigint;
  payload: string;
  session: string | null;
  origin: string;
  gap_reason?: unknown;
}
interface StateRow extends EventRow {
  started_ms: bigint | null;
  status: "open" | "ended" | "no_signal";
}

function unpack({ payload, session, origin, gap_reason: gapReason }: EventRow): PublicActivity {
  if (typeof payload !== "string" || Buffer.byteLength(payload) > ACTIVITY_EVENT_BYTES)
    throw new Error("activity: size");
  const event = storedActivity(parseJsonPreservingNumbers(payload));
  if (
    event.origin !== origin ||
    (event.subject === "observation" ? null : event.session) !== session
  )
    throw new Error("activity: scope");
  if (gapReason === null || gapReason === undefined) return event;
  if (gapReason !== "capacity" || event.subject !== "observation" || event.phase !== "gap")
    throw new Error("activity: gap");
  return Object.freeze({ ...event, reason: gapReason });
}

type Connection = Database.Database | DatabaseSync;
function snapshot(db: Connection, read: () => Snapshot): Snapshot {
  if ("transaction" in db) return db.transaction(read).deferred();
  db.exec("BEGIN DEFERRED");
  try {
    const result = read();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// Uma única fotografia. A abertura sem escrita, o escopo do cursor e a
// política de reconexão são responsabilidade do leitor de perfil (#1320).
export function readActivity(db: Connection, query: Query = {}): Snapshot {
  const { after = 0, limit = 128, session = null } = query;
  if (
    !Number.isSafeInteger(after) ||
    after < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 512
  )
    throw new Error("activity: query");
  return snapshot(db, () => {
    const now = (query.now ?? Date.now)();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("activity: clock");
    const clock = db
      .prepare(
        `SELECT generation, position, (SELECT value FROM state_meta WHERE key='schema_version') AS version,
       max(dropped, coalesce((SELECT max(position) FROM activity_events WHERE expires_ms<=?),0)) AS lost,
       state_dropped + (SELECT count(*) FROM activity_state WHERE expires_ms<=?) AS discarded
       FROM activity_clock WHERE singleton=1`,
      )
      .get(now, now) as {
      version: string;
      generation: string;
      position: bigint;
      lost: bigint;
      discarded: bigint;
    };
    const position = safeInteger(clock.position, "position");
    const lost = safeInteger(clock.lost, "lost");
    if (
      clock.version !== String(schemaVersion) ||
      !/^[0-9a-f]{32}$/u.test(clock.generation) ||
      lost < 0 ||
      lost > position ||
      clock.discarded < 0
    )
      throw new Error("activity: format");
    // A coluna é opcional para leitores. Examine o esquema na mesma
    // fotografia da página, sem migrar a base nem inferir o motivo do payload.
    const hasGapReason =
      db
        .prepare("SELECT 1 FROM pragma_table_info('activity_events') WHERE name='gap_reason'")
        .get() !== undefined;
    const gapReason = hasGapReason
      ? "CASE WHEN gap_reason IS NULL OR gap_reason='capacity' THEN gap_reason ELSE 'invalid' END"
      : "NULL";
    const rows = db
      .prepare(
        `SELECT position,origin,session,${gapReason} AS gap_reason,
      CASE WHEN octet_length(payload)<=${String(ACTIVITY_EVENT_BYTES)} THEN payload END AS payload FROM activity_events
      WHERE position>? AND expires_ms>? AND (? IS NULL OR session=?)
      ORDER BY position LIMIT ?`,
      )
      // Mesmo corte de prefixo da compactação, mesmo se origens tiverem prazos distintos.
      .all(Math.max(after, lost), now, session, session, limit + 1) as EventRow[];
    const more = rows.length > limit;
    if (more) rows.pop();
    const current = db
      .prepare(
        `SELECT s.position,s.origin,s.session,s.started_ms,
      CASE WHEN octet_length(s.payload)<=${String(ACTIVITY_EVENT_BYTES)} THEN s.payload END AS payload,
      CASE WHEN s.ended=1 THEN 'ended'
           WHEN round(l.expires_at*1000)>? AND o.seen_ms<=? AND o.expires_ms>? THEN 'open'
           ELSE 'no_signal' END AS status
      FROM activity_state s
      LEFT JOIN activity_origins o ON s.origin=o.origin
      LEFT JOIN workflow_run_fence f ON f.run_id='watch:'||o.origin AND f.fence=o.fence
      LEFT JOIN workflow_run_locks l ON l.run_id=f.run_id AND l.holder=o.holder
      WHERE s.expires_ms>? AND (? IS NULL OR s.session=?)
      ORDER BY s.position LIMIT 1025`,
      )
      .all(now, now, now, now, session, session) as StateRow[];
    if (current.length > 1024) throw new Error("activity: state");
    return {
      generation: clock.generation,
      position,
      gap: after < lost || after > position,
      stateDropped: safeInteger(clock.discarded, "state_dropped"),
      more,
      next: more ? safeInteger(rows[limit - 1]?.position ?? 0, "next") : position,
      events: rows.map(unpack),
      state: current.map((row) => ({
        event: unpack(row),
        status: row.status,
        startedAtMs: row.started_ms === null ? null : safeInteger(row.started_ms, "started_ms"),
      })),
    };
  });
}
