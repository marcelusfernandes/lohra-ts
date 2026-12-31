import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { withCronStoreGuard } from "../src/cron/store-guard.js";
import { contentionTimeout, cronGuardWorkers } from "./helpers/cron-guard-workers.js";

const worker = resolve(import.meta.dirname, "workers", "cron-store-guard-worker.ts");
const workers = cronGuardWorkers();

afterEach(workers.cleanup);

function fixture(): { root: string; jobs: string; events: string } {
  const root = workers.fixture("lohra-cron-guard-");
  return { root, jobs: join(root, "cron", "jobs.json"), events: join(root, "events.txt") };
}

function launch(
  root: string,
  jobs: string,
  events: string,
  label: string,
  mode: "hold" | "enter" | "throw",
) {
  const proc = workers.launch(
    root,
    label,
    worker,
    jobs,
    mode,
    join(root, `release-${label}`),
    events,
    label,
  );
  const marker = mode === "hold" ? "ENTER" : "READY";
  return { ...proc, ready: () => proc.waitFor(marker, () => proc.output.stdout.includes(marker)) };
}

describe("cron store transactional guard", () => {
  it("serializes two independent PIDs across an explicit barrier", async () => {
    const { root, jobs, events } = fixture();
    const a = launch(root, jobs, events, "A", "hold");
    await a.ready();
    const b = launch(root, jobs, events, "B", "enter");
    await b.ready();
    writeFileSync(join(root, "release-A"), "go");
    expect(await a.close(), a.output.stderr).toBe(0);
    expect(await b.close(), b.output.stderr).toBe(0);
    expect(readFileSync(events, "utf8").trim().split(/\r?\n/u)).toEqual([
      "ENTER-A",
      "EXIT-A",
      "ENTER-B",
      "EXIT-B",
    ]);
    expect(a.child.pid).not.toBe(b.child.pid);
  });

  it(
    "never steals a living paused owner when the contender reaches its deadline",
    async () => {
      const { root, jobs, events } = fixture();
      const a = launch(root, jobs, events, "A", "hold");
      await a.ready();
      const b = launch(root, jobs, events, "B", "enter");
      await b.ready();
      await b.guardResult();
      expect(await b.close(), b.output.stderr).toBe(2);
      expect(b.output.stdout).toContain("GUARD_RESULT SQLITE_BUSY\n");
      expect(b.output.stdout).not.toContain("ENTER");
      expect(b.output.stderr).toContain("timed out after 2000 ms");
      expect(b.output.stderr).toContain("code=SQLITE_BUSY");
      expect(readFileSync(events, "utf8")).toBe("ENTER-A\n");
      expect(a.child.exitCode).toBeNull();
      expect(a.child.signalCode).toBeNull();
      writeFileSync(join(root, "release-A"), "go");
      expect(await a.close(), a.output.stderr).toBe(0);
      const c = launch(root, jobs, events, "C", "enter");
      await c.ready();
      expect(await c.close(), c.output.stderr).toBe(0);
      expect(readFileSync(events, "utf8")).toBe("ENTER-A\nEXIT-A\nENTER-C\nEXIT-C\n");
    },
    contentionTimeout(3),
  );

  it("releases ownership after the holder is killed, without deleting a foreign lock", async () => {
    const { root, jobs, events } = fixture();
    const a = launch(root, jobs, events, "A", "hold");
    await a.ready();
    a.child.kill("SIGKILL");
    await a.close();
    const started = Date.now();
    const b = launch(root, jobs, events, "B", "enter");
    await b.ready();
    expect(await b.close(), b.output.stderr).toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(readFileSync(events, "utf8").trim().split(/\r?\n/u)).toEqual([
      "ENTER-A",
      "ENTER-B",
      "EXIT-B",
    ]);
  });

  it("propagates callback failure and closes the connection; IO errors retain a cause", () => {
    const { root, jobs } = fixture();
    const sentinel = new Error("CALLBACK_SENTINEL");
    expect(() =>
      withCronStoreGuard(jobs, () => {
        throw sentinel;
      }),
    ).toThrow(sentinel);
    expect(withCronStoreGuard(jobs, () => "reopened")).toBe("reopened");
    const blockingFile = join(root, "file");
    writeFileSync(blockingFile, "not a directory");
    try {
      withCronStoreGuard(join(blockingFile, "jobs.json"), () => "unreachable");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).cause).toBeInstanceOf(Error);
    }
  });

  it("rejects a thenable before releasing the transaction", () => {
    const { jobs } = fixture();
    const asyncCallback = () => Promise.resolve("must not run");
    const compileTimeRejection = (): Promise<string> => {
      // @ts-expect-error an asynchronous callback cannot hold a synchronous transaction
      return withCronStoreGuard(jobs, asyncCallback);
    };
    void compileTimeRejection;
    expect(() => withCronStoreGuard(jobs, asyncCallback as unknown as () => string)).toThrow(
      "callback must be synchronous",
    );
    expect(withCronStoreGuard(jobs, () => "after rejection")).toBe("after rejection");
  });
});
