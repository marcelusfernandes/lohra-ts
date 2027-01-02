import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { afterEach } from "vitest";

import type { ReviewLimits, ReviewSpend } from "../../../src/review/budget-isolated.js";
import { openStateDatabase } from "../../../src/state/connection.js";
import { LockRepository } from "../../../src/state/locks.js";
import {
  ReviewBudgetRepository,
  type ReviewAdmission,
  type ReviewSettlement,
} from "../../../src/state/review-budget.js";
import { WorkflowRepository } from "../../../src/state/workflow-repository.js";

export const empty: ReviewSpend = {
  calls: 0,
  rounds: 0,
  knownTokens: 0,
  estimatedCostMicros: 0,
  callsWithoutTokens: 0,
  callsWithoutCost: 0,
};
export const initialMs = 1_000_000;
export const configuration: ReviewLimits = {
  maxCalls: 5,
  maxRounds: 5,
  maxInFlight: 3,
  deadlineMs: initialMs + 90_000,
};
export const scope = { runId: "run", taskId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" };
export const quote = { rounds: 1, tokens: 2, costMicros: 3 } as const;
export const completed: ReviewSettlement = {
  outcome: "completed",
  confirmed: true,
  measurement: { tokens: 2, costMicros: 3 },
};
const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const action of cleanup.splice(0).reverse()) action();
});

export function setup() {
  const root = mkdtempSync(join(tmpdir(), "lohra-saldo-da-revisao-"));
  cleanup.push(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const path = join(root, "state.db");
  let now = initialMs;
  const open = () => {
    const connection = openStateDatabase(path, { environment: {} });
    const { database } = connection;
    cleanup.push(() => {
      if (database.open) connection.close();
    });
    return {
      connection,
      account: new ReviewBudgetRepository(database, () => now),
      locks: new LockRepository(database),
      workflow: new WorkflowRepository(database),
    };
  };
  const setup = open();
  const lease = (holder: string, runId = scope.runId) => {
    const fence = setup.locks.acquireRunLease(runId, holder, now / 1_000, 1);
    if (fence === null) throw new Error("test must own the run");
    return { holder, fence };
  };
  const owner = lease("owner");
  return {
    ...setup,
    owner,
    open,
    lease,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    path,
    sentPath: join(root, "sent.txt"),
  };
}

export function id(result: ReviewAdmission): string {
  if ("denial" in result) throw new Error(`unexpected denial: ${result.denial}`);
  return result.id;
}

export function worker(env: ReturnType<typeof setup>, mode = "complete", taskId = scope.taskId) {
  const fixture = fileURLToPath(new URL("./local-executor.ts", import.meta.url));
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      fixture,
      env.path,
      env.sentPath,
      taskId,
      env.owner.holder,
      String(env.owner.fence),
      String(env.now()),
      mode,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  cleanup.push(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  child.stdin.on("error", (error) => {
    child.emit("error", error);
  });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once("close", (code, signal) => {
        resolve({ code, signal });
      });
      child.once("error", reject);
    },
  );
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (part: string) => {
    stderr += part;
  });
  return {
    pid: child.pid,
    start: () => child.stdin.end("go\n"),
    next: async () => {
      const line = await output.next();
      if (line.done) throw new Error(`local executor closed: ${stderr}`);
      return line.value;
    },
    async finished() {
      return { ...(await closed), stderr };
    },
    async stop() {
      child.kill("SIGKILL");
      return this.finished();
    },
  };
}

export function sends(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
}
