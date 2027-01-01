import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { CronStore } from "../src/cron/store.js";
import { contentionTimeout, cronGuardWorkers } from "./helpers/cron-guard-workers.js";

const worker = resolve(import.meta.dirname, "workers", "cron-store-worker.ts");
const claimWorker = resolve(import.meta.dirname, "workers", "cron-claim-store-worker.ts");
const workers = cronGuardWorkers();

afterEach(workers.cleanup);

function fixture(): string {
  return workers.fixture("lohra-cron-orphan-");
}

function launch(home: string, mode: string, label: string) {
  const ready = join(home, `ready-${label}`);
  const release = join(home, `release-${label}`);
  const proc = workers.launch(home, label, worker, mode, home, ready, release);
  return { ...proc, release, ready: () => proc.waitFor("ready file", () => existsSync(ready)) };
}

function launchClaim(home: string, mode: string, label: string, jobId: string, now: number) {
  const ready = join(home, `claim-ready-${label}`);
  const release = join(home, `claim-release-${label}`);
  const result = join(home, `claim-result-${label}.json`);
  const proc = workers.launch(
    home,
    label,
    claimWorker,
    mode,
    home,
    jobId,
    String(now),
    ready,
    release,
    result,
  );
  return {
    ...proc,
    release,
    result,
    ready: () => proc.waitFor("claim-ready file", () => existsSync(ready)),
  };
}

describe("CronStore across processes", () => {
  it(
    "does not let a live guard holder be bypassed by list",
    async () => {
      const home = fixture();
      const holder = launch(home, "hold", "holder");
      await holder.ready();
      const contender = launch(home, "list", "contender");
      await contender.ready();
      await contender.guardResult();
      expect(await contender.close(), contender.output.stderr).toBe(2);
      expect(contender.output.stdout).toContain("GUARD_RESULT SQLITE_BUSY\n");
      expect(contender.output.stderr).toContain("timed out after 2000 ms");
      expect(contender.output.stderr).toContain("code=SQLITE_BUSY");
      expect(holder.child.exitCode).toBeNull();
      expect(holder.child.signalCode).toBeNull();
      writeFileSync(holder.release, "go");
      expect(await holder.close(), holder.output.stderr).toBe(0);
      expect(new CronStore(home).list()).toEqual([]);
    },
    contentionTimeout(2),
  );

  for (const mode of ["hold", "hold-after-rename"]) {
    it(`recovers after owner death ${mode} with valid JSON within 10 seconds`, async () => {
      const home = fixture();
      const store = new CronStore(home);
      store.add({ name: "initial", prompt: "p", type: "interval", value: 5 });
      const holder = launch(home, mode, "holder");
      await holder.ready();
      holder.child.kill("SIGKILL");
      await holder.close();
      const started = Date.now();
      const jobs = store.list();
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(jobs).toHaveLength(mode === "hold" ? 1 : 2);
      expect(
        () => JSON.parse(readFileSync(join(home, "cron", "jobs.json"), "utf8")) as unknown,
      ).not.toThrow();
    });
  }

  it("preserves concurrent additions from distinct PIDs", async () => {
    const home = fixture();
    const a = launch(home, "add", "a");
    const b = launch(home, "add", "b");
    await Promise.all([a.ready(), b.ready()]);
    writeFileSync(a.release, "go");
    writeFileSync(b.release, "go");
    expect(await a.close()).toBe(0);
    expect(await b.close()).toBe(0);
    expect(new CronStore(home).list()).toHaveLength(2);
  });
});

describe("CronStore.tryClaimDue across processes", () => {
  it("grants one claim to two PIDs released at the same barrier", async () => {
    const home = fixture();
    const store = new CronStore(home);
    const job = store.add({ name: "once", prompt: "p", type: "once", value: 100 });
    const a = launchClaim(home, "claim-after-release", "a", job.id, 100);
    const b = launchClaim(home, "claim-after-release", "b", job.id, 100);
    await Promise.all([a.ready(), b.ready()]);
    expect(a.child.pid).not.toBe(b.child.pid);
    writeFileSync(a.release, "go");
    writeFileSync(b.release, "go");
    expect(await a.close(), a.output.stderr).toBe(0);
    expect(await b.close(), b.output.stderr).toBe(0);
    const outcomes = [a.result, b.result].map(
      (path) =>
        JSON.parse(readFileSync(path, "utf8")) as { winner: boolean; lastRun: number | null },
    );
    expect(outcomes.filter((outcome) => outcome.winner)).toEqual([{ winner: true, lastRun: null }]);
    expect(store.get(job.id)?.last_run_at).toBe(100);
  });

  it("allows another claimant when a waiting process dies before commit", async () => {
    const home = fixture();
    const store = new CronStore(home);
    const job = store.add({ name: "once", prompt: "p", type: "once", value: 100 });
    const holder = launchClaim(home, "hold-guard", "holder", job.id, 100);
    await holder.ready();
    const blocked = launchClaim(home, "blocked", "blocked", job.id, 100);
    await blocked.ready();
    blocked.child.kill("SIGKILL");
    await blocked.close();
    expect(existsSync(blocked.result)).toBe(false);
    writeFileSync(holder.release, "go");
    expect(await holder.close(), holder.output.stderr).toBe(0);
    expect(store.tryClaimDue(job.id, 100)?.id).toBe(job.id);
  });

  it("does not retry a once occurrence after the claimant dies after commit", async () => {
    const home = fixture();
    const store = new CronStore(home);
    const job = store.add({ name: "once", prompt: "p", type: "once", value: 100 });
    const claimed = launchClaim(home, "claim-then-hold", "claimed", job.id, 100);
    await claimed.ready();
    expect(
      JSON.parse(readFileSync(claimed.result, "utf8")) as {
        winner: boolean;
        lastRun: number | null;
      },
    ).toEqual({ winner: true, lastRun: null });
    claimed.child.kill("SIGKILL");
    await claimed.close();
    expect(store.tryClaimDue(job.id, 100)).toBeNull();
    expect(store.get(job.id)?.last_run_at).toBe(100);
  }, 12_000);
});
