import { interruptedExitCode, openScenario } from "./scenario.js";

const [root, runId, now, point, provider] = process.argv.slice(2);
if (!root || !runId || !now || (point !== "registration" && point !== "progress"))
  throw new Error("missing interruption worker arguments");

const { service } = openScenario(
  root,
  () => Number(now),
  (prompt) => {
    if (point === "registration") return new Promise(() => undefined);
    // The sequential dependencies ensure two completed progress writes are
    // already durable as the third leaf enters collect().
    if (prompt === "finish") process.exit(interruptedExitCode);
    return { status: "complete", output: prompt };
  },
);
const result = service.start(
  null,
  {},
  {
    resumeRunId: runId,
    ...(provider === undefined ? {} : { routeOverride: { provider } }),
  },
);
if ("error" in result) throw new Error(result.error);
// Exit without service shutdown or lease release in either case.
if (point === "registration") process.exit(interruptedExitCode);
await service.status(runId, true);
throw new Error("run finished before the requested interruption");
