import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type Database from "better-sqlite3";

import {
  committed,
  decodeIntent,
  expired,
  maxIntentBytes,
  prepareIntent,
  type ChatWriteRequest,
  type ChatWriteIntent,
  type ChatIntentState,
} from "./chat-intent.js";
import { SupervisionLeaseConfirmation } from "./chat-supervision-lease.js";

type RequestMode = "new" | "short" | "verified-short";
interface Row {
  readonly holder: string | null;
  readonly pid: bigint | null;
  readonly pending: string | null;
  readonly receipt: string | null;
}

// A wall-clock timeout cannot fence out an already running external command.
// The local state file has one OS PID namespace. Only proven process death
// permits takeover; a reused PID or an inconclusive probe stays busy.
function busy(pid: bigint | null): boolean {
  if (pid === null) return false;
  if (pid <= 0n || pid > 2147483647n) return true;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

/**
 * One local turn per session. The SQLite writer lock protects adoption and
 * acknowledgement. All subsequent mutations check this acquisition's fence.
 * No DB transaction spans an external effect or an await.
 */
export class ChatEffects {
  readonly #holder = randomUUID();
  // "new" = vincular a nova mensagem, número = preservar a original,
  // null = esta chamada não fornece prova para outra continuação.
  #request: "new" | bigint | null = null;
  #scope = "dialogue";
  #supervision: SupervisionLeaseConfirmation | undefined;

  constructor(
    private readonly db: Database.Database,
    private readonly session: string,
  ) {}

  private change(sql: string, ...params: (string | number | bigint | null)[]): void {
    this.checkedWrite(false, sql, ...params);
  }

  private checkedWrite(
    claiming: boolean,
    sql: string,
    ...params: (string | number | bigint | null)[]
  ): void {
    let changes: number | "busy" | "error";
    try {
      changes = this.db.prepare(sql).run(...params).changes;
    } catch (error) {
      // A trigger may put private request text in its error. Keep only a
      // fixed classification and discard the driver's message and cause.
      changes =
        claiming &&
        error instanceof Error &&
        "code" in error &&
        typeof error.code === "string" &&
        error.code.startsWith("SQLITE_BUSY")
          ? "busy"
          : "error";
    }
    if (changes === "busy") throw new Error("CHAT_SESSION_BUSY");
    if (changes === "error") throw new Error("CHAT_EFFECT_STATE_ERROR");
    if (changes !== 1) throw new Error("CHAT_EFFECT_FENCE_LOST");
  }

  private available(): Row | undefined {
    const previous = this.db
      .prepare("SELECT holder, pid, pending, receipt FROM chat_effects WHERE session_id = ?")
      .get(this.session) as Row | undefined;
    if (previous && busy(previous.pid)) throw new Error("CHAT_SESSION_BUSY");
    return previous;
  }

  // Retire a prova do diálogo anterior ANTES de qualquer envio. Uma queda
  // ou cancelamento mantém a sessão sem prova mesmo que o histórico não
  // esteja vazio. A reserva de um efeito tem sua própria reconciliação.
  private startRequest(mode: RequestMode, pending: boolean, scope?: string): void {
    const row = this.db
      .prepare(
        `SELECT s.chat_request_id AS previous, m.id AS active,
          CASE WHEN octet_length(s.chat_request_scope) <= 64 THEN s.chat_request_scope END AS scope
       FROM sessions s
       LEFT JOIN messages m ON m.id = s.chat_request_id AND m.session_id = s.id
         AND m.active = 1 AND m.role = 'user' AND m.content <> ''
       WHERE s.id = ?`,
      )
      .get(this.session) as
      { previous: unknown; active: bigint | null; scope: unknown } | undefined;
    const saved = row?.scope;
    const valid =
      row?.active &&
      typeof saved === "string" &&
      (saved === "dialogue" || /^[a-f0-9]{64}$/u.test(saved));
    if (
      !pending &&
      mode === "verified-short" &&
      (!valid || (saved !== "dialogue" && saved !== scope))
    )
      throw new Error("CHAT_VERIFY_RESEND_REQUEST");
    if (row && row.previous !== null) {
      this.change(
        "UPDATE sessions SET chat_request_id = NULL, chat_request_scope = NULL WHERE id = ?",
        this.session,
      );
      if (
        !this.db
          .prepare(
            `SELECT 1 FROM chat_effects c JOIN sessions s ON s.id = c.session_id
         WHERE s.id = ? AND c.holder = ? AND s.chat_request_id IS NULL AND s.chat_request_scope IS NULL`,
          )
          .get(this.session, this.#holder)
      )
        throw new Error("CHAT_EFFECT_FENCE_LOST");
    }
    if (pending || (mode !== "new" && !valid)) return;
    this.#request = mode === "new" ? "new" : (row?.active ?? null);
    // Uma continuação sem contrato preserva o vínculo da entrada retida.
    this.#scope =
      mode !== "new" && typeof saved === "string" && saved !== "dialogue"
        ? saved
        : (scope ?? "dialogue");
  }

  claim(
    mode?: RequestMode,
    scope?: string,
    requireContext?: () => void,
  ): { pending: string | null; receipt: string | null } {
    if (this.#supervision) throw new Error("CHAT_EFFECT_FENCE_LOST");
    const acquire = this.db.transaction(() => {
      const row = this.available();
      if (row?.pending == null) requireContext?.();
      if (row === undefined) {
        this.checkedWrite(
          requireContext !== undefined,
          "INSERT INTO chat_effects (session_id, holder, pid) VALUES (?, ?, ?)",
          this.session,
          this.#holder,
          process.pid,
        );
      } else {
        this.checkedWrite(
          requireContext !== undefined,
          "UPDATE chat_effects SET holder = ?, pid = ? WHERE session_id = ? AND holder IS ?",
          this.#holder,
          process.pid,
          this.session,
          row.holder,
        );
        if (row.pending !== null) this.expire(row.pending);
      }
      if (mode) this.startRequest(mode, row?.pending != null, scope);
      return { pending: row?.pending ?? null, receipt: row?.receipt ?? null };
    });
    // A descoberta usa o mesmo snapshot da checagem de posse. A promoção
    // falha se ele vencer, antes de o turno ficar apto a despachar.
    return requireContext === undefined ? acquire.immediate() : acquire.deferred();
  }

  // The budget ledger correlates its reservation with this acquisition,
  // without transferring or creating another ownership token.
  supervisionFence(pending: string): string {
    const owned = this.db
      .prepare(
        "SELECT 1 FROM main.chat_effects WHERE session_id = ? AND holder = ? AND pid = ? AND pending = ?",
      )
      .get(this.session, this.#holder, process.pid, pending);
    if (!owned) throw new Error("CHAT_EFFECT_FENCE_LOST");
    return this.#holder;
  }

  supervisionReceipt(pending: string): string {
    const fence = this.supervisionFence(pending);
    const raw = this.db
      .prepare(
        `SELECT CAST(receipt AS BLOB) FROM main.chat_effects
         WHERE session_id = ? AND holder = ? AND pending = ? AND typeof(receipt) = 'text'
           AND octet_length(receipt) BETWEEN 1 AND 32768`,
      )
      .pluck()
      .get(this.session, fence, pending);
    if (!Buffer.isBuffer(raw)) throw new Error("CHAT_EFFECT_UNCERTAIN");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  }

  trackSupervision(pending: string): void {
    if (this.#supervision || !this.db.inTransaction) throw new Error("CHAT_EFFECT_TRANSACTION");
    this.supervisionFence(pending);
    this.#supervision = new SupervisionLeaseConfirmation(this.db, pending);
  }

  supervisionReleased(pending: string): boolean {
    if (this.#supervision?.pending !== pending) throw new Error("CHAT_EFFECT_FENCE_LOST");
    return this.#supervision.released();
  }

  confirmSupervisionHistory(pending: string, write: () => void, confirm: () => void): void {
    if (this.#supervision?.pending !== pending) throw new Error("CHAT_EFFECT_FENCE_LOST");
    this.supervisionFence(pending);
    this.#supervision.finishHistory(write, confirm, () => {
      this.discard(pending, committed);
    });
  }

  acknowledge(id: string): void {
    this.db
      .transaction(() => {
        const row = this.available();
        if (!id || row?.pending !== id) throw new Error("CHAT_EFFECT_ID_MISMATCH");
        this.change(
          "DELETE FROM chat_effects WHERE session_id = ? AND holder IS ? AND pending = ?",
          this.session,
          row.holder,
          id,
        );
      })
      .immediate();
  }

  // A savepoint inside someone else's transaction is not durable permission
  // to dispatch. Only reserve the *first* effect, never attach to an old one.
  reserveWrite(id: string, request: ChatWriteRequest): void {
    if (this.db.inTransaction) throw new Error("CHAT_EFFECT_TRANSACTION");
    const { raw, expires } = prepareIntent(this.session, id, request);
    this.db
      .transaction(() => {
        this.change(
          `UPDATE chat_effects SET pending = ?, receipt = NULL, intent_json = ?, intent_expires_ms = ?
         WHERE session_id = ? AND holder = ? AND pending IS NULL`,
          id,
          raw,
          expires,
          this.session,
          this.#holder,
        );
        const owned = this.db
          .prepare(
            `SELECT 1 FROM chat_effects WHERE session_id = ? AND holder = ? AND pending = ?
         AND receipt IS NULL AND intent_json = ? AND intent_expires_ms = ?`,
          )
          .get(this.session, this.#holder, id, raw, expires);
        if (!owned) throw new Error("CHAT_EFFECT_FENCE_LOST");
      })
      .immediate();
  }

  // Always called under BEGIN IMMEDIATE. A refused cleanup is an error,
  // never permission to return an expired request.
  private expire(id: string): void {
    const due = this.db
      .prepare(
        `SELECT 1 FROM chat_effects WHERE session_id = ? AND holder = ?
       AND pending = ? AND intent_expires_ms <= ?`,
      )
      .get(this.session, this.#holder, id, Date.now());
    if (due) this.discard(id, expired);
  }

  private discard(id: string, marker: string): void {
    this.change(
      `UPDATE chat_effects SET intent_json = ?, intent_expires_ms = NULL
       WHERE session_id = ? AND holder = ? AND pending = ?`,
      marker,
      this.session,
      this.#holder,
      id,
    );
    const discarded = this.db
      .prepare(
        `SELECT 1 FROM chat_effects WHERE session_id = ? AND holder = ? AND pending = ?
       AND intent_json = ? AND intent_expires_ms IS NULL`,
      )
      .get(this.session, this.#holder, id, marker);
    if (!discarded) throw new Error("CHAT_EFFECT_FENCE_LOST");
  }

  readIntent(id: string, expectedReceipt?: string): ChatIntentState {
    return this.db
      .transaction(() => {
        this.expire(id);
        // Bound the read in SQLite, before decoding potentially corrupt text.
        const row = this.db
          .prepare(
            `SELECT CASE WHEN intent_json IS NULL THEN NULL
                     WHEN typeof(intent_json) = 'text' AND octet_length(intent_json) <= ?
                     THEN CAST(intent_json AS BLOB) ELSE 0 END AS bytes,
                CASE WHEN intent_expires_ms IS NULL THEN NULL
                     WHEN typeof(intent_expires_ms) = 'integer' THEN intent_expires_ms
                     ELSE -1 END AS expires
         FROM chat_effects WHERE session_id = ? AND holder = ? AND pending = ?
           AND (? IS NULL OR receipt = ?)`,
          )
          .get(
            maxIntentBytes,
            this.session,
            this.#holder,
            id,
            expectedReceipt ?? null,
            expectedReceipt ?? null,
          ) as { bytes: unknown; expires: unknown } | undefined;
        if (!row) throw new Error("CHAT_EFFECT_FENCE_LOST");
        return decodeIntent(this.session, id, row.bytes, row.expires);
      })
      .immediate();
  }

  // Every effect first invalidates any proof collected earlier in this turn.
  reserve(id: string, current: string | null): void {
    this.change(
      `UPDATE chat_effects SET pending = ?, receipt = NULL, intent_json = NULL, intent_expires_ms = NULL
       WHERE session_id = ? AND holder = ? AND pending IS ?`,
      id,
      this.session,
      this.#holder,
      current,
    );
  }

  record(id: string, receipt: string): void {
    this.change(
      "UPDATE chat_effects SET receipt = ? WHERE session_id = ? AND holder = ? AND pending = ?",
      receipt,
      this.session,
      this.#holder,
      id,
    );
  }

  // Only a single compound write can get a second receipt, to record a
  // subsequent veto. Match the old value and the exact live intent. A later
  // opaque effect may already have consumed both under this very same fence.
  recordWrite(intent: ChatWriteIntent, previous: string | null, next: string): void {
    if (this.db.inTransaction) throw new Error("CHAT_EFFECT_TRANSACTION");
    const { pending } = intent;
    const same = (receipt: string | null) => {
      const state = this.readIntent(pending);
      if (state.status !== "pending" || !isDeepStrictEqual(state.intent, intent))
        throw new Error("CHAT_EFFECT_INTENT_INVALID");
      return this.db
        .prepare(
          "SELECT 1 FROM chat_effects WHERE session_id = ? AND holder = ? AND pending = ? AND receipt IS ?",
        )
        .get(this.session, this.#holder, pending, receipt);
    };
    try {
      this.db
        .transaction(() => {
          if (!same(previous)) throw new Error("CHAT_EFFECT_INTENT_INVALID");
          if (previous === next) return;
          this.record(pending, next);
          if (!same(next)) throw new Error("CHAT_EFFECT_STATE_ERROR");
        })
        .immediate();
    } catch (error) {
      // If a veto cannot be stored, the formerly positive receipt must
      // no longer suffice for recovery. Never discard a different intent
      // or a replacement receipt, even if it has the same session and ID.
      if (previous !== null)
        this.db
          .transaction(() => {
            if (same(previous)) this.discard(pending, expired);
          })
          .immediate();
      throw error;
    }
  }

  commit(pending: string | null, write: () => void): void {
    this.commitOwned(pending, "history", write);
  }

  // One sessions UPDATE, without consuming the private request. No other
  // chat can take over between the ownership check and the increment.
  commitUsage(pending: string | null, write: () => void): void {
    this.commitOwned(pending, "usage", write);
  }

  // Nunca reconstrua um pedido a partir de um aviso ou de um resumo.
  // O incremento de uso pode ser gravado sozinho e não confirma histórico.
  private confirmRequest(before: bigint): void {
    const anchor = this.#request;
    if (anchor === null) return;
    const latest = this.db
      .prepare(
        "SELECT max(id) FROM messages WHERE session_id = ? AND active = 1 AND role = 'user' AND id > ?",
      )
      .pluck()
      .get(this.session, before) as bigint | null;
    if (latest === null) throw new Error("CHAT_EFFECT_STATE_ERROR");
    const id = anchor === "new" ? latest : anchor;
    // A compactação pode ter removido a entrada original de uma sequência.
    if (
      !this.db
        .prepare(
          "SELECT 1 FROM messages WHERE id = ? AND session_id = ? AND active = 1 AND role = 'user'",
        )
        .get(id, this.session)
    )
      return;
    this.change(
      "UPDATE sessions SET chat_request_id = ?, chat_request_scope = ? WHERE id = ?",
      id,
      this.#scope,
      this.session,
    );
    if (
      !this.db
        .prepare(
          "SELECT 1 FROM sessions WHERE id = ? AND chat_request_id = ? AND chat_request_scope = ?",
        )
        .get(this.session, id, this.#scope)
    )
      throw new Error("CHAT_EFFECT_STATE_ERROR");
  }

  private commitOwned(pending: string | null, kind: "usage" | "history", write: () => void): void {
    this.db
      .transaction(() => {
        const owner = this.db.prepare(
          `SELECT intent_json IS NOT NULL AS has_intent FROM chat_effects
           WHERE session_id = ? AND holder = ? AND pending IS ?`,
        );
        const owned = owner.get(this.session, this.#holder, pending) as
          { has_intent: bigint } | undefined;
        if (!owned) throw new Error("CHAT_EFFECT_FENCE_LOST");
        if (kind === "usage") {
          try {
            write();
            // RAISE(IGNORE) can suppress the increment without throwing.
            if (!this.db.prepare("SELECT 1 WHERE changes() = 1").get())
              throw new Error("CHAT_EFFECT_STATE_ERROR");
          } catch {
            // Never echo SQLite trigger messages with private data.
            throw new Error("CHAT_EFFECT_STATE_ERROR");
          }
          if (!owner.get(this.session, this.#holder, pending))
            throw new Error("CHAT_EFFECT_FENCE_LOST");
          return;
        }
        const before = this.db
          .prepare("SELECT coalesce(max(id), 0) FROM messages")
          .pluck()
          .get() as bigint;
        write();
        this.confirmRequest(before);
        if (!owner.get(this.session, this.#holder, pending))
          throw new Error("CHAT_EFFECT_FENCE_LOST");
        // A crash after commitTurn but before release must not reintroduce
        // the same request into history. Keep the pending receipt protected.
        if (pending !== null && owned.has_intent && !this.#supervision?.deferHistory(pending))
          this.discard(pending, committed);
      })
      .immediate();
  }

  release(success: boolean, pending: string | null): void {
    if (this.#supervision) {
      this.#supervision.release(pending, () => {
        this.releaseOwned(success, pending);
      });
      return;
    }
    this.releaseOwned(success, pending);
  }

  private releaseOwned(success: boolean, pending: string | null): void {
    const statement =
      success || pending === null
        ? "DELETE FROM chat_effects"
        : "UPDATE chat_effects SET holder = NULL, pid = NULL";
    this.change(
      statement + " WHERE session_id = ? AND holder = ? AND pending IS ?",
      this.session,
      this.#holder,
      pending,
    );
  }
}
