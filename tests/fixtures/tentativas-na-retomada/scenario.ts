import { join } from "node:path";

import { openStateDatabase, WorkflowRepository } from "../../../src/state/index.js";
import { durableFromRow } from "../../../src/workflow/durable-view.js";
import { productionOwnershipStore } from "../../../src/workflow/ownership-store.js";
import type { ChildResult } from "../../../src/workflow/runtime.js";
import { RUN_LEASE_TTL, WorkflowService } from "../../../src/workflow/service.js";
import { withLeafSandbox } from "../../workflow-service-durability.fixture.js";

export const initialTime = 1_000;
export const interruptedExitCode = 73;

export function workflowSpec() {
  return {
    meta: { name: "tentativas-na-retomada" },
    nodes: [
      { id: "draft", type: "agent", prompt: "draft", provider: "original" },
      { id: "check", type: "agent", prompt: "check", depends_on: ["draft"], provider: "original" },
      {
        id: "finish",
        type: "agent",
        prompt: "finish",
        depends_on: ["check"],
        provider: "original",
      },
    ],
  };
}

export const quotaResult = {
  status: "failed",
  output: "mock quota exhausted",
  errorKind: "quota_exhausted",
  retryAfter: null,
} satisfies ChildResult;

export function openScenario(
  root: string,
  now: () => number,
  collect: (id: string) => ChildResult | Promise<ChildResult> = () => quotaResult,
) {
  const connection = openStateDatabase(join(root, "state.db"));
  const warnings: string[] = [];
  const calls: string[] = [];
  const retries: { delay: number; fire(): void; cancelled: boolean }[] = [];
  const runtime = withLeafSandbox({
    spawn: ({ prompt }: { prompt: string }) => {
      calls.push(prompt);
      return prompt;
    },
    collect,
    cancel(): void {},
    steer(): void {},
  });
  const service = new WorkflowService({
    runtime,
    store: productionOwnershipStore(connection.database, { now }),
    homeRoot: root,
    onWarning: (message) => warnings.push(message),
    timerFactory: (delay, fire) => {
      const timer = { delay, fire, cancelled: false };
      if (delay !== RUN_LEASE_TTL / 3) retries.push(timer);
      return {
        cancel: () => {
          timer.cancelled = true;
        },
      };
    },
  });
  return {
    service,
    database: connection.database,
    warnings,
    calls,
    retries,
    close: async () => {
      await service.shutdown();
      connection.close();
    },
  };
}

export function readRun(root: string, runId: string) {
  const connection = openStateDatabase(join(root, "state.db"));
  try {
    const row = new WorkflowRepository(connection.database).getRunState(runId);
    if (row === null) throw new Error(`missing run ${runId}`);
    return { row, view: durableFromRow(row) };
  } finally {
    connection.close();
  }
}
