import { appendFileSync } from "node:fs";
import { once } from "node:events";

import { openStateDatabase } from "../../../src/state/connection.js";
import { ReviewBudgetRepository } from "../../../src/state/review-budget.js";

const [databasePath, sentPath, taskId, holder, fence, now, mode] = process.argv.slice(2);
if (!databasePath || !sentPath || !taskId || !holder || !fence || !now) {
  throw new Error("Missing local executor parameters");
}

const connection = openStateDatabase(databasePath, { environment: {} });
const repository = new ReviewBudgetRepository(connection.database, () => Number(now));
const scope = { runId: "run", taskId };
const owner = { holder, fence: Number(fence) };

try {
  const start = once(process.stdin, "data");
  process.stdout.write("ready\n");
  await start;
  process.stdin.pause();

  const reserved = repository.reserve(scope, owner, "reviewer", {
    rounds: 1,
    tokens: 2,
    costMicros: 3,
  });
  if ("denial" in reserved) {
    process.stdout.write(`denied:${reserved.denial}\n`);
  } else {
    const parked = () => new Promise<never>(() => setInterval(() => undefined, 1_000));
    if (mode === "before") {
      process.stdout.write(`reserved:${reserved.id}\n`);
      await parked();
    }
    const denial = repository.send(scope, owner, reserved.id);
    if (denial) throw new Error(`Lost reservation: ${denial}`);

    // Controlled local executor. The append is external to the ledger transaction.
    if (mode !== "gap") {
      appendFileSync(sentPath, `${String(process.pid)}\n`);
      repository.confirmSend(scope, owner, reserved.id);
    }
    if (mode === "measured") {
      repository.recordMeasurement(scope, owner, reserved.id, { tokens: 2, costMicros: null });
    }
    if (mode === "after" || mode === "gap" || mode === "measured") {
      process.stdout.write(`admitted:${reserved.id}\n`);
      await parked();
    }
    repository.settle(scope, owner, reserved.id, {
      outcome: "completed",
      confirmed: true,
      measurement: { tokens: 2, costMicros: 3 },
    });
    process.stdout.write("completed\n");
  }
} finally {
  connection.close();
}
