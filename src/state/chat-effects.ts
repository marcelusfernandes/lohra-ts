import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";

import {
  reserveWrite,
  readIntent,
  type ChatWriteRequest,
  type ChatIntentState,
} from "./chat-intent.js";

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

function requireChange(result: Database.RunResult): void {
  if (result.changes !== 1) throw new Error("CHAT_EFFECT_FENCE_LOST");
}

/**
 * One local turn per session. The SQLite writer lock protects adoption and
 * acknowledgement. All subsequent mutations check this acquisition's fence.
 * No DB transaction spans an external effect or an await.
 */
export class ChatEffects {
  readonly #holder = randomUUID();

  constructor(
    private readonly db: Database.Database,
    private readonly session: string,
  ) {}

  private available(): Row | undefined {
    const previous = this.db
      .prepare("SELECT holder, pid, pending, receipt FROM chat_effects WHERE session_id = ?")
      .get(this.session) as Row | undefined;
    if (previous && busy(previous.pid)) throw new Error("CHAT_SESSION_BUSY");
    return previous;
  }

  claim(): { pending: string | null; receipt: string | null } {
    return this.db
      .transaction(() => {
        const row = this.available();
        if (row === undefined) {
          requireChange(
            this.db
              .prepare("INSERT INTO chat_effects (session_id, holder, pid) VALUES (?, ?, ?)")
              .run(this.session, this.#holder, process.pid),
          );
        } else {
          requireChange(
            this.db
              .prepare(
                "UPDATE chat_effects SET holder = ?, pid = ? WHERE session_id = ? AND holder IS ?",
              )
              .run(this.#holder, process.pid, this.session, row.holder),
          );
        }
        return { pending: row?.pending ?? null, receipt: row?.receipt ?? null };
      })
      .immediate();
  }

  acknowledge(id: string): void {
    this.db
      .transaction(() => {
        const row = this.available();
        if (!id || row?.pending !== id) throw new Error("CHAT_EFFECT_ID_MISMATCH");
        requireChange(
          this.db
            .prepare(
              "DELETE FROM chat_effects WHERE session_id = ? AND holder IS ? AND pending = ?",
            )
            .run(this.session, row.holder, id),
        );
      })
      .immediate();
  }

  reserveWrite(_id: string, _request: ChatWriteRequest): void {
    reserveWrite();
  }

  readIntent(_id: string): ChatIntentState {
    return readIntent();
  }

  // Every effect first invalidates any proof collected earlier in this turn.
  reserve(id: string, current: string | null): void {
    requireChange(
      this.db
        .prepare(
          "UPDATE chat_effects SET pending = ?, receipt = NULL WHERE session_id = ? AND holder = ? AND pending IS ?",
        )
        .run(id, this.session, this.#holder, current),
    );
  }

  record(id: string, receipt: string): void {
    requireChange(
      this.db
        .prepare(
          "UPDATE chat_effects SET receipt = ? WHERE session_id = ? AND holder = ? AND pending = ?",
        )
        .run(receipt, this.session, this.#holder, id),
    );
  }

  commit(pending: string | null, write: () => void): void {
    this.db
      .transaction(() => {
        const owned = this.db
          .prepare(
            "SELECT 1 FROM chat_effects WHERE session_id = ? AND holder = ? AND pending IS ?",
          )
          .get(this.session, this.#holder, pending);
        if (!owned) throw new Error("CHAT_EFFECT_FENCE_LOST");
        write();
      })
      .immediate();
  }

  release(success: boolean, pending: string | null): void {
    const statement =
      success || pending === null
        ? "DELETE FROM chat_effects"
        : "UPDATE chat_effects SET holder = NULL, pid = NULL";
    requireChange(
      this.db
        .prepare(statement + " WHERE session_id = ? AND holder = ? AND pending IS ?")
        .run(this.session, this.#holder, pending),
    );
  }
}
