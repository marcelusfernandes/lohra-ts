import { writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";

import {
  SessionRepository,
  readChatSupervisionBudget,
  recordChatSupervisionDecision,
  reserveChatSupervisionAttempt,
  stateDatabasePath,
  type ChatSupervisionAttempt,
  type ChatSupervisionResources,
  type ChatSupervisionResult,
} from "../../../src/state/index.js";
import { profile, session, startTime } from "./profile.js";

export type Command =
  | { readonly action: "reserve"; readonly revision: string; readonly quote: number }
  | { readonly action: "start" | "read" | "revalidate" | "close" }
  | { readonly action: "clock"; readonly now: number }
  | { readonly action: "pause" | "cancel" | "revoke"; readonly revision: string }
  | { readonly action: "settle" | "hold-settle"; readonly result: ChatSupervisionResult };

const scratch = process.argv[2] ?? "";
if (!scratch || !process.send) throw new Error("invalid fixture process");
const setup = profile(scratch);
let clock = startTime;
let attempt: ChatSupervisionAttempt | undefined;
let resources: ChatSupervisionResources | undefined;
Date.now = () => clock;

function handle(command: Command): unknown {
  switch (command.action) {
    case "reserve":
      attempt = reserveChatSupervisionAttempt(setup.environment, setup.budgetTarget, {
        expectedRevision: command.revision,
        maxTokens: command.quote,
      });
      return { id: attempt.id, pid: process.pid };
    case "start":
      resources = attempt?.start();
      return { maxTokens: resources?.maxTokens, deadlineMs: resources?.deadlineMs };
    case "read": {
      const database = new Database(stateDatabasePath(setup.environment), { readonly: true });
      database.defaultSafeIntegers(true);
      try {
        const totals = new SessionRepository(database).usage(session);
        const pending = database
          .prepare("SELECT pending FROM chat_effects WHERE session_id = ?")
          .pluck()
          .get(session);
        return {
          budget: readChatSupervisionBudget(setup.environment, setup.budgetTarget),
          totals,
          pending,
        };
      } finally {
        database.close();
      }
    }
    case "pause":
    case "cancel":
    case "revoke":
      return recordChatSupervisionDecision(setup.environment, setup.target, {
        action: command.action,
        expectedRevision: command.revision,
      });
    case "revalidate":
      attempt?.revalidate();
      return "checked";
    case "clock":
      clock = command.now;
      return "advanced";
    case "settle":
      return attempt?.settle(command.result);
    case "hold-settle":
      return attempt?.settle(command.result, () => {
        // The session increment ran inside a transaction whose ledger and
        // consumption cannot become durable before this callback returns.
        writeFileSync(join(scratch, "inside-settlement"), "ready", { flag: "wx" });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
        throw new Error("fixture was not interrupted");
      });
    case "close":
      attempt?.close();
      attempt = undefined;
      return "closed";
  }
}

process.on("message", (command: Command) => {
  try {
    process.send?.({ value: handle(command) });
  } catch (error) {
    process.send?.({ error: error instanceof Error ? error.message : "fixture failed" });
  }
});
process.send({ value: "ready" });
