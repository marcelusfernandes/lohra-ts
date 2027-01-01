import type Database from "better-sqlite3";

import { LockRepository } from "./locks.js";
import { systemPromptText } from "../context/system-prompt.js";
import type { SystemBands } from "../transports/types.js";
import { stringifyJsonPreservingNumbers } from "../serialization/json-numbers.js";
import { nullableInteger, safeInteger } from "./values.js";

export interface CompactionResult {
  readonly summarizedCount: number;
  readonly keptCount: number;
}

/** The synthetic "user" message every compaction leads with, before the
 * "assistant" summary itself -- see `compactHistory` below for why. Single
 * source of truth: `src/conversation/compaction.ts`'s `buildSummaryMessages`
 * imports this instead of keeping its own copy.
 *
 * Issue #584: this is persisted TEXT, written into new sessions from this
 * commit forward -- it changed from Portuguese to English so the lead
 * matches the rest of the (English) system/summary prompt it sits next to.
 * A session compacted before this change still has the OLD string stored in
 * its `messages` rows; `loadMessages`/`reconstructMessage` below never
 * validate a `role: "user"` message's `content` against this constant, so
 * an old lead loads back byte-for-byte, same as any other persisted
 * message -- this rename never invalidates a session already on disk. */
export const SUMMARY_LEAD_TEXT = "(summary of the earlier conversation follows)";

export interface CreateSessionInput {
  readonly id: string;
  readonly source?: string;
  readonly model?: string | null;
  /** Issue #586 (épico #575): a plain string (every caller today) persists
   * exactly as before -- only `system_prompt` gets written, the three band
   * columns stay NULL. The three-band form ALSO writes the flattened text
   * into `system_prompt` (via `systemPromptText`, same join rule
   * `SystemPromptSnapshot.text` uses) so a reader that only knows the
   * single column -- there are several: `getSession`/`listSessions`/the
   * gateway session list -- keeps working unchanged. */
  readonly systemPrompt?: string | SystemBands | null;
  readonly parentSessionId?: string | null;
  readonly cwd?: string | null;
  readonly title?: string | null;
  readonly startedAt?: number;
}

export interface MessageInput {
  readonly role: string;
  readonly content?: string | null;
  readonly toolCallId?: string | null;
  readonly toolCalls?: unknown;
  readonly name?: string | null;
  readonly createdAt?: number;
  readonly finishReason?: string | null;
  readonly reasoning?: string | null;
  readonly providerData?: unknown;
}

export interface UsageIncrement {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly reasoningTokens?: number;
  readonly apiCalls?: number;
  /** Respostas que informaram consumo, descontadas as chamadas sem medição. */
  readonly measuredCalls?: number;
  readonly realUsd?: number | null;
  readonly grossUsd?: number | null;
}

export interface RecordTurnInput {
  readonly user: MessageInput;
  readonly assistant: MessageInput;
  readonly usage?: UsageIncrement | null;
}

export interface SessionUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly apiCallCount: number;
  readonly pricedCallCount: number | null;
  readonly actualCostUsd: number | null;
  readonly estimatedCostUsd: number | null;
}

type SqliteInteger = bigint | number;
type Row = Readonly<Record<string, unknown>>;

function meaningful(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

function jsonText(value: unknown): string | null {
  return meaningful(value) ? stringifyJsonPreservingNumbers(value) : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function number(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

function reconstructMessage(row: Row): Readonly<Record<string, unknown>> {
  const role = String(row.role);
  if (role === "user") return { role, content: text(row.content) };
  if (role === "tool") {
    return {
      role,
      name: text(row.tool_name),
      tool_call_id: text(row.tool_call_id),
      content: text(row.content),
    };
  }
  if (role === "assistant") {
    const hasToolCalls = text(row.tool_calls) !== null;
    const result: Record<string, unknown> = {
      role,
      content: hasToolCalls && text(row.content) === "" ? null : (text(row.content) ?? ""),
      finish_reason: text(row.finish_reason),
    };
    if (text(row.reasoning)) result.reasoning = text(row.reasoning);
    if (text(row.tool_calls)) result.tool_calls = JSON.parse(text(row.tool_calls) as string);
    if (text(row.reasoning_details))
      result.provider_data = JSON.parse(text(row.reasoning_details) as string);
    return result;
  }
  if (role === "system") return { role, content: text(row.content) };
  throw new Error(`SESSION_MESSAGE_ROLE_INVALID:${role}`);
}

export class SessionRepository {
  // Owns its own LockRepository over the SAME connection (issue #252): both
  // read/write the same `database` handle passed in below, so every caller
  // that already constructs a SessionRepository (chat.ts, the gateway) gets
  // compaction locking for free, with zero changes at those call sites.
  private readonly locks: LockRepository;

  public constructor(
    private readonly database: Database.Database,
    private readonly now: () => number = () => Date.now() / 1000,
    private readonly ftsEnabled = true,
  ) {
    this.locks = new LockRepository(database);
  }

  public createSession(input: CreateSessionInput): void {
    const bands =
      typeof input.systemPrompt === "object" && input.systemPrompt !== null
        ? input.systemPrompt
        : null;
    const flattened =
      input.systemPrompt === undefined || input.systemPrompt === null
        ? null
        : systemPromptText(input.systemPrompt);
    this.database
      .prepare(
        `INSERT INTO sessions
         (id, source, model, system_prompt, system_prompt_stable, system_prompt_context,
          system_prompt_volatile, parent_session_id, started_at, cwd, title)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.source ?? "cli",
        input.model ?? null,
        flattened,
        bands?.stable ?? null,
        bands?.context ?? null,
        bands?.volatile ?? null,
        input.parentSessionId ?? null,
        input.startedAt ?? this.now(),
        input.cwd ?? null,
        input.title ?? null,
      );
  }

  /** Issue #586 (épico #575): restores the prompt-caching bands for a
   * session, tolerant of a row written before this column existed --
   * `system_prompt_stable IS NULL` (every pre-#586 row, and every row
   * created from a plain string) means "no bands were ever split out",
   * never "read the row and find out it's broken": the whole flattened
   * `system_prompt` becomes `stable`, `context`/`volatile` empty. `null`
   * only when the session itself doesn't exist. */
  public systemPromptBands(id: string): SystemBands | null {
    const row = this.database
      .prepare(
        "SELECT system_prompt, system_prompt_stable, system_prompt_context, system_prompt_volatile FROM sessions WHERE id = ?",
      )
      .get(id) as Row | undefined;
    if (row === undefined) return null;
    if (typeof row.system_prompt_stable === "string") {
      return {
        stable: row.system_prompt_stable,
        context: typeof row.system_prompt_context === "string" ? row.system_prompt_context : "",
        volatile: typeof row.system_prompt_volatile === "string" ? row.system_prompt_volatile : "",
      };
    }
    return {
      stable: typeof row.system_prompt === "string" ? row.system_prompt : "",
      context: "",
      volatile: "",
    };
  }

  /** Issue #587 AC: persists a title generated by the profile's
   * `defaultAuxModel` (`AuxClient.title`) -- `title TEXT` already exists on
   * `sessions` (no migration), and `listSessions`/`getSession` already
   * SELECT it, so `session_search browse` picks this up with no change of
   * its own (`SessionSearchTool` forwards `SearchRepository.listSessions()`
   * verbatim). Never throws on a missing id -- an UPDATE matching zero rows
   * is a no-op, same as calling this after the session's already gone. */
  public setTitle(id: string, title: string): void {
    this.database.prepare("UPDATE sessions SET title = ? WHERE id = ?").run(title, id);
  }

  public endSession(id: string, reason: string, endedAt = this.now()): void {
    this.database
      .prepare("UPDATE sessions SET ended_at = ?, end_reason = ? WHERE id = ?")
      .run(endedAt, reason, id);
  }

  public getSession(id: string): Row | null {
    const row = this.database.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as
      Row | undefined;
    return row ?? null;
  }

  public listSessions(
    options: { readonly limit?: number; readonly includeArchived?: boolean } = {},
  ): readonly Row[] {
    const clauses = ["source != 'orchestration'"];
    if (!(options.includeArchived ?? false)) clauses.push("archived = 0");
    const rows = this.database
      .prepare(
        `SELECT id, title, model, parent_session_id, started_at, ended_at,
                end_reason, message_count FROM sessions
         WHERE ${clauses.join(" AND ")}
         ORDER BY started_at DESC LIMIT ?`,
      )
      .all(Math.max(0, options.limit ?? 50)) as Row[];
    // session_search serializes this projection directly. SQLite returns INTEGERs as bigint.
    return rows.map((row) => ({
      ...row,
      message_count: nullableInteger(row.message_count as SqliteInteger | null, "message_count"),
    }));
  }

  private insertMessage(sessionId: string, message: MessageInput): number {
    const result = this.database
      .prepare(
        `INSERT INTO messages
           (session_id, role, content, tool_call_id, tool_calls, tool_name,
            timestamp, finish_reason, reasoning, reasoning_details, active)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(
        sessionId,
        message.role,
        message.content ?? null,
        message.toolCallId ?? null,
        jsonText(message.toolCalls),
        message.name ?? null,
        message.createdAt ?? this.now(),
        message.finishReason ?? null,
        message.reasoning ?? null,
        jsonText(message.providerData),
      );
    return safeInteger(result.lastInsertRowid, "messages.id");
  }

  // Raw copy of a previously-stored row into a fresh row (issue #252,
  // compaction's "reinsert the kept tail" step) -- unlike insertMessage,
  // takes already-serialized column values verbatim instead of running them
  // back through jsonText()/meaningful(), so a value that survived one
  // round-trip through the DB can never come out reformatted or truncated
  // by a second one.
  private insertMessageRow(sessionId: string, row: Row): number {
    const result = this.database
      .prepare(
        `INSERT INTO messages
           (session_id, role, content, tool_call_id, tool_calls, tool_name,
            timestamp, finish_reason, reasoning, reasoning_details, active)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(
        sessionId,
        row.role,
        row.content,
        row.tool_call_id,
        row.tool_calls,
        row.tool_name,
        row.timestamp,
        row.finish_reason,
        row.reasoning,
        row.reasoning_details,
      );
    return safeInteger(result.lastInsertRowid, "messages.id");
  }

  public acquireCompressionLock(
    sessionId: string,
    holder: string,
    now: number,
    ttlSeconds: number,
  ): boolean {
    return this.locks.acquireCompressionLock(sessionId, holder, now, ttlSeconds);
  }

  public releaseCompressionLock(sessionId: string, holder: string): boolean {
    return this.locks.releaseCompressionLock(sessionId, holder);
  }

  /**
   * Atomically rewrites `sessionId`'s active history (issue #252): every
   * currently-active row is deactivated, `input.summary` is inserted as a
   * fresh assistant message, and the trailing `input.keepTailCount` rows
   * (the ones the caller decided must survive untouched) are reinserted
   * verbatim right after it. Reinserting the kept tail — instead of leaving
   * its original rows alone — is deliberate: `loadMessages` orders by `id`,
   * and the summary's own row always gets a HIGHER id than rows already in
   * the table, so leaving the kept tail's original (lower) ids in place
   * would put the summary AFTER the tail it's supposed to precede.
   * Refuses to write (throws) unless `holder` currently holds the
   * compression lock for `sessionId` — invariant 4, checked inside the same
   * transaction as the write, never as a separate racy step. Returns
   * `{ summarizedCount: 0, keptCount }` without writing anything when there
   * is nothing left to fold (the caller's futile-compaction signal).
   */
  public compactHistory(
    sessionId: string,
    holder: string,
    now: number,
    input: { readonly keepTailCount: number; readonly summary: string },
  ): CompactionResult {
    const transaction = this.database.transaction(() => {
      const heldLock = this.database
        .prepare(
          "SELECT 1 FROM compression_locks WHERE session_id = ? AND holder = ? AND expires_at > ?",
        )
        .get(sessionId, holder, now);
      if (heldLock === undefined) {
        throw new Error(`COMPRESSION_LOCK_NOT_HELD:${sessionId}`);
      }
      const rows = this.database
        .prepare("SELECT * FROM messages WHERE session_id = ? AND active = 1 ORDER BY id")
        .all(sessionId) as Row[];
      const keepCount = Math.min(Math.max(0, Math.trunc(input.keepTailCount)), rows.length);
      const summarizedCount = rows.length - keepCount;
      if (summarizedCount <= 0) return { summarizedCount: 0, keptCount: rows.length };

      const toKeep = rows.slice(summarizedCount);
      const placeholders = rows.map(() => "?").join(",");
      this.database
        .prepare(`UPDATE messages SET active = 0 WHERE id IN (${placeholders})`)
        .run(...rows.map((row) => row.id as SqliteInteger));

      // Shape matches src/conversation/compaction.ts's buildSummaryMessages:
      // a synthetic "user" lead (SUMMARY_LEAD_TEXT above -- the single
      // source of truth compaction.ts imports from here) followed by the
      // "assistant" summary itself, never a bare "assistant" message
      // first. Anthropic's Messages API rejects a request whose first
      // message isn't role "user" (400) -- this is what keeps every
      // Anthropic-route turn working the first time a session compacts.
      this.insertMessage(sessionId, { role: "user", content: SUMMARY_LEAD_TEXT, createdAt: now });
      this.insertMessage(sessionId, {
        role: "assistant",
        content: input.summary,
        createdAt: now,
        finishReason: "stop",
      });
      let inserted = 2;
      for (const row of toKeep) {
        this.insertMessageRow(sessionId, row);
        inserted += 1;
      }
      // message_count tracks the ACTIVE row count, not a lifetime insert
      // counter -- every other writer here (recordTurn, recordMessages,
      // appendMessage) only ever adds because nothing before compaction
      // ever deactivated a row, so "+= inserted" alone happened to be
      // correct by coincidence. Deactivating `rows.length` rows above
      // means this write has to net both sides, or listSessions()/the
      // gateway's session list would report more messages than are
      // actually active after every compaction.
      this.database
        .prepare("UPDATE sessions SET message_count = message_count - ? + ? WHERE id = ?")
        .run(rows.length, inserted, sessionId);
      return { summarizedCount, keptCount: toKeep.length };
    });
    return transaction();
  }

  // #1046: message_count follows the active history. tool_call_count is cumulative,
  // one entry per assistant request, including pending and failed calls. Replies
  // and compactHistory's copies of the kept tail never add requests. A legacy
  // session starts from its stored counter, without recounting inactive copies.
  private countNewMessages(sessionId: string, messages: readonly MessageInput[]): void {
    let calls = 0;
    for (const message of messages) {
      if (message.role === "assistant" && Array.isArray(message.toolCalls))
        calls += message.toolCalls.length;
    }
    this.database
      .prepare(
        `UPDATE sessions SET message_count = message_count + ?,
          tool_call_count = COALESCE(tool_call_count, 0) + ? WHERE id = ?`,
      )
      .run(messages.length, calls, sessionId);
  }

  public appendMessage(sessionId: string, message: MessageInput): number {
    const transaction = this.database.transaction(() => {
      const id = this.insertMessage(sessionId, message);
      this.countNewMessages(sessionId, [message]);
      return id;
    });
    return transaction();
  }

  public recordTurn(sessionId: string, input: RecordTurnInput): void {
    this.recordMessages(sessionId, [input.user, input.assistant], input.usage);
  }

  public recordMessages(
    sessionId: string,
    messages: readonly MessageInput[],
    usage?: UsageIncrement | null,
  ): void {
    const transaction = this.database.transaction(() => {
      for (const message of messages) this.insertMessage(sessionId, message);
      this.countNewMessages(sessionId, messages);
      if (usage !== undefined && usage !== null) this.addUsage(sessionId, usage);
    });
    transaction();
  }

  public loadMessages(
    sessionId: string,
    activeOnly = true,
  ): readonly Readonly<Record<string, unknown>>[] {
    const active = activeOnly ? " AND active = 1" : "";
    const rows = this.database
      .prepare(`SELECT * FROM messages WHERE session_id = ?${active} ORDER BY id`)
      .all(sessionId) as Row[];
    return rows.map(reconstructMessage);
  }

  public addUsage(sessionId: string, usage: UsageIncrement): void {
    const apiCalls = Math.max(1, Math.trunc(usage.apiCalls || 1));
    const measured = usage.measuredCalls ?? apiCalls;
    if (!Number.isSafeInteger(measured) || measured < 0 || measured > apiCalls)
      throw new Error("SESSION_INVALID_MEASURED_CALLS");
    const update = this.database
      .prepare(
        `UPDATE sessions SET
           input_tokens = COALESCE(input_tokens, 0) + ?,
           output_tokens = COALESCE(output_tokens, 0) + ?,
           cache_read_tokens = COALESCE(cache_read_tokens, 0) + ?,
           cache_write_tokens = COALESCE(cache_write_tokens, 0) + ?,
           reasoning_tokens = COALESCE(reasoning_tokens, 0) + ?,
           api_call_count = COALESCE(api_call_count, 0) + ?,
           priced_call_count = COALESCE(priced_call_count, 0) +
             CASE WHEN ? IS NULL THEN 0 ELSE ? END,
           actual_cost_usd = CASE WHEN ? IS NULL THEN actual_cost_usd
             ELSE COALESCE(actual_cost_usd, 0) + ? END,
           estimated_cost_usd = CASE WHEN ? IS NULL THEN estimated_cost_usd
             ELSE COALESCE(estimated_cost_usd, 0) + ? END
         WHERE id = ?`,
      )
      .run(
        usage.inputTokens ?? 0,
        usage.outputTokens ?? 0,
        usage.cacheReadTokens ?? 0,
        usage.cacheWriteTokens ?? 0,
        usage.reasoningTokens ?? 0,
        apiCalls,
        usage.realUsd ?? null,
        measured,
        usage.realUsd ?? null,
        usage.realUsd ?? null,
        usage.grossUsd ?? null,
        usage.grossUsd ?? null,
        sessionId,
      );
    // Confira o UPDATE antes de sair do savepoint de recordMessages.
    if (usage.measuredCalls !== undefined && update.changes !== 1)
      throw new Error("SESSION_USAGE_NOT_RECORDED");
  }

  public usage(sessionId: string): SessionUsage | null {
    const row = this.database
      .prepare(
        `SELECT input_tokens, output_tokens, cache_read_tokens,
                cache_write_tokens, reasoning_tokens, api_call_count,
                priced_call_count, actual_cost_usd, estimated_cost_usd
         FROM sessions WHERE id = ?`,
      )
      .get(sessionId) as Row | undefined;
    if (row === undefined) return null;
    return {
      inputTokens: safeInteger(row.input_tokens as SqliteInteger, "input_tokens"),
      outputTokens: safeInteger(row.output_tokens as SqliteInteger, "output_tokens"),
      cacheReadTokens: safeInteger(
        (row.cache_read_tokens ?? 0n) as SqliteInteger,
        "cache_read_tokens",
      ),
      cacheWriteTokens: safeInteger(
        (row.cache_write_tokens ?? 0n) as SqliteInteger,
        "cache_write_tokens",
      ),
      reasoningTokens: safeInteger(
        (row.reasoning_tokens ?? 0n) as SqliteInteger,
        "reasoning_tokens",
      ),
      apiCallCount: safeInteger(row.api_call_count as SqliteInteger, "api_call_count"),
      pricedCallCount: nullableInteger(
        row.priced_call_count as SqliteInteger | null,
        "priced_call_count",
      ),
      actualCostUsd: number(row.actual_cost_usd),
      estimatedCostUsd: number(row.estimated_cost_usd),
    };
  }

  public lineageRootToTip(sessionId: string): readonly string[] {
    const chain: string[] = [];
    const seen = new Set<string>();
    let current: string | null = sessionId;
    for (let count = 0; count < 100 && current !== null && !seen.has(current); count += 1) {
      const row = this.getSession(current);
      if (row === null) break;
      chain.push(current);
      seen.add(current);
      current = text(row.parent_session_id);
    }
    return chain.reverse();
  }

  // `messages_fts_ai` (src/state/schema.ts) inserts on every message INSERT
  // and never deletes -- a compaction's UPDATE ... SET active = 0 (above)
  // deactivates the folded rows but leaves their FTS entries in place
  // forever. Without `m.active = 1` here, a compacted session's search
  // results included the same hit twice: once from the still-indexed
  // deactivated row, once from whatever replaced it (issue #287).
  public searchMessages(query: string, limit = 10): readonly Row[] {
    if (!this.ftsEnabled || query.trim().length === 0) return [];
    try {
      const rows = this.database
        .prepare(
          `SELECT messages_fts.session_id AS session_id,
                  messages_fts.message_id AS message_id,
                  m.role AS role,
                  snippet(messages_fts, 0, '[', ']', '…', 12) AS snippet
           FROM messages_fts JOIN messages m ON m.id = messages_fts.message_id
           WHERE messages_fts MATCH ? AND m.active = 1
           ORDER BY bm25(messages_fts)
           LIMIT ?`,
        )
        .all(query, limit) as Row[];
      return rows.map((row) => ({
        ...row,
        message_id: safeInteger(row.message_id as SqliteInteger, "messages_fts.message_id"),
      }));
    } catch (error) {
      if (
        error instanceof Error &&
        /fts5: syntax error|unterminated string|malformed MATCH/i.test(error.message)
      ) {
        return [];
      }
      throw error;
    }
  }
}
