import { writeFileSync } from "node:fs";
import Database from "better-sqlite3";

import { ChatEffects } from "../../../src/state/chat-effects.js";
import {
  readChatSupervisionDecision,
  recordChatSupervisionDecision,
  stateDatabasePath,
  type ChatSupervisionChange,
  type ChatSupervisionDecision,
  type ChatSupervisionTarget,
} from "../../../src/state/index.js";

export interface Request {
  readonly environment: Readonly<Record<string, string>>;
  readonly target: ChatSupervisionTarget;
  readonly operation: "hold" | "read" | "write";
  readonly change: ChatSupervisionChange;
  readonly barrier?: string;
}

process.once("message", (request: Request) => {
  const { environment, target, operation, change, barrier } = request;
  try {
    if (operation === "read") {
      process.send?.({ decision: readChatSupervisionDecision(environment, target) });
    } else if (operation === "hold") {
      const db = new Database(stateDatabasePath(environment), { fileMustExist: true });
      db.defaultSafeIntegers(true);
      const lease = new ChatEffects(db, target.sessionId);
      const { pending } = lease.claim();
      process.once("message", () => {
        lease.release(false, pending);
        db.close();
        process.disconnect?.();
      });
      process.send?.({ held: true, pending });
      return;
    } else if (barrier !== undefined) {
      // Crash at the outer transaction's commit boundary. The public
      // transition and all of its SQL have finished when the barrier opens.
      const transaction = Object.getOwnPropertyDescriptor(Database.prototype, "transaction")
        ?.value as Database.Database["transaction"] | undefined;
      if (!transaction) throw new Error("TEST_TRANSACTION_MISSING");
      Database.prototype.transaction = function (write) {
        if (this.inTransaction) return transaction.call(this, write);
        return transaction.call(this, () => {
          const decision = write() as ChatSupervisionDecision;
          writeFileSync(barrier, decision.status);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
          throw new Error("TEST_CRASH_BARRIER_TIMEOUT");
        });
      };
      process.send?.({ decision: recordChatSupervisionDecision(environment, target, change) });
    } else {
      process.send?.({ decision: recordChatSupervisionDecision(environment, target, change) });
    }
  } catch (cause) {
    process.send?.({ error: cause instanceof Error ? cause.message : "unknown" });
  }
  process.disconnect?.();
});
