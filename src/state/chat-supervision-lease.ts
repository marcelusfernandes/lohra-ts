import type Database from "better-sqlite3";

// Both markers belong to one live supervision connection. SQLite rolls
// them back with the respective release or proposed history.
export class SupervisionLeaseConfirmation {
  #writingHistory = false;

  constructor(
    private readonly database: Database.Database,
    readonly pending: string,
  ) {
    database.exec(`
      CREATE TEMP TABLE chat_supervision_confirmation (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        released INTEGER NOT NULL CHECK (released IN (0, 1)),
        history INTEGER NOT NULL CHECK (history IN (0, 1))
      ) STRICT;
      INSERT INTO temp.chat_supervision_confirmation VALUES (1, 0, 0);
    `);
  }

  released(): boolean {
    return (
      this.database
        .prepare("SELECT 1 FROM temp.chat_supervision_confirmation WHERE released = 1")
        .get() !== undefined
    );
  }

  release(pending: string | null, write: () => void): void {
    this.database
      .transaction(() => {
        if (pending !== this.pending) throw new Error("CHAT_EFFECT_FENCE_LOST");
        write();
        this.update(
          "UPDATE temp.chat_supervision_confirmation SET released = 1 WHERE released = 0",
        );
      })
      .immediate();
  }

  finishHistory(write: () => void, confirm: () => void, consume: () => void): void {
    if (this.#writingHistory || !this.database.inTransaction)
      throw new Error("CHAT_EFFECT_TRANSACTION");
    this.#writingHistory = true;
    try {
      write();
      confirm();
      if (
        this.database
          .prepare("SELECT 1 FROM temp.chat_supervision_confirmation WHERE history = 1")
          .get()
      ) {
        consume();
        this.update("UPDATE temp.chat_supervision_confirmation SET history = 0 WHERE history = 1");
      }
    } finally {
      this.#writingHistory = false;
    }
  }

  deferHistory(pending: string): boolean {
    if (!this.#writingHistory) return false;
    if (pending !== this.pending) throw new Error("CHAT_EFFECT_FENCE_LOST");
    this.update("UPDATE temp.chat_supervision_confirmation SET history = 1 WHERE history = 0");
    return true;
  }

  private update(sql: string): void {
    if (this.database.prepare(sql).run().changes !== 1) throw new Error("CHAT_EFFECT_STATE_ERROR");
  }
}
