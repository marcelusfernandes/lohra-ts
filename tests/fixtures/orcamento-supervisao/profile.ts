import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";

import { readBoundedFile } from "../../../src/commands/chat-recovery-file.js";
import { ChatEffects } from "../../../src/state/chat-effects.js";
import type { ChatSupervisionBudgetTarget } from "../../../src/state/chat-supervision-budget.js";
import { SessionRepository, openStateForEnvironment } from "../../../src/state/index.js";

export const session = "session-a";
export const task = "pending-a";
export const secret = "synthetic-private-request";
export const startTime = 1_800_000_000_000;
export const defaultLimits = { deadlineMs: startTime + 5000, maxRestarts: 2, maxTokens: 10 };

export function profile(scratch: string) {
  const environment = { HOME: scratch, LOHRA_HOME: join(scratch, "profile") };
  const cwd = join(scratch, "workspace");
  const file = join(cwd, "delivery.txt");
  const target = {
    sessionId: session,
    taskId: task,
    cwd,
    contractDigest: null,
  } as const;
  const budgetTarget: ChatSupervisionBudgetTarget = {
    ...target,
    observe: () => ({ contractDigest: null }),
  };
  return { environment, cwd, file, target, budgetTarget };
}

export function seed(scratch: string, proof = true) {
  const setup = profile(scratch);
  mkdirSync(setup.cwd);
  writeFileSync(setup.file, "synthetic-delivery");
  const connection = openStateForEnvironment(setup.environment);
  const { database } = connection;
  new SessionRepository(database).createSession({ id: session, cwd: setup.cwd });
  seedPending(database, setup.cwd, setup.file, task, proof);
  return { ...setup, connection, database };
}

export function seedPending(
  database: Database.Database,
  cwd: string,
  file: string,
  id: string,
  proof = true,
) {
  const lease = new ChatEffects(database, session);
  lease.claim();
  if (proof) {
    lease.reserveWrite(id, {
      cwd,
      request: secret,
      contractDigest: null,
      obligations: ["write_file"],
    });
    lease.record(id, JSON.stringify(readBoundedFile(file).receipt));
  } else {
    lease.reserve(id, null);
  }
  lease.release(false, id);
}
