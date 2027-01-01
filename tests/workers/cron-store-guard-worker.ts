import { appendFileSync, existsSync } from "node:fs";

import { withCronStoreGuard } from "../../src/cron/store-guard.js";
import { RELEASE_MS, reportGuardResult } from "../helpers/cron-guard-protocol.js";

const [path, mode, releasePath, eventsPath, label] = process.argv.slice(2);
if (!path || !mode || !releasePath || !eventsPath || !label) {
  throw new Error("worker arguments missing");
}

process.stdout.write("READY\n");
try {
  withCronStoreGuard(path, () => {
    appendFileSync(eventsPath, `ENTER-${label}\n`);
    process.stdout.write("ENTER\n");
    if (mode === "hold") {
      const sleeper = new Int32Array(new SharedArrayBuffer(4));
      const deadline = performance.now() + RELEASE_MS;
      while (!existsSync(releasePath)) {
        if (performance.now() >= deadline) throw new Error("release barrier timed out");
        Atomics.wait(sleeper, 0, 0, 20);
      }
    }
    if (mode === "throw") throw new Error("CALLBACK_SENTINEL");
    appendFileSync(eventsPath, `EXIT-${label}\n`);
  });
  if (mode === "enter") reportGuardResult("OK");
  process.stdout.write("DONE\n");
} catch (error) {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : null;
  const causeCode =
    cause && "code" in cause && typeof cause.code === "string" ? cause.code : "none";
  if (mode === "enter") reportGuardResult(causeCode);
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}; cause=${cause?.message ?? "none"}; code=${causeCode}\n`,
  );
  process.exitCode = 2;
}
