import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { RUN_LEASE_TTL } from "../src/workflow/service.js";
import {
  initialTime,
  interruptedExitCode,
  openScenario,
  readRun,
  workflowSpec,
} from "./fixtures/tentativas-na-retomada/scenario.js";

const worker = fileURLToPath(
  new URL("./fixtures/tentativas-na-retomada/interrupt-worker.ts", import.meta.url),
);
const roots: string[] = [];
const expectedDelays = [120, 240, 480, 960];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function profile() {
  const root = mkdtempSync(join(tmpdir(), "lohra-tentativas-"));
  roots.push(root);
  return root;
}

async function waitForQuota(service: ReturnType<typeof openScenario>["service"], runId: string) {
  expect(await service.status(runId, true)).toMatchObject({
    status: "paused",
    pause_reason: "quota_exhausted",
  });
}

async function fourQuotaPauses(root: string) {
  const clock = { now: initialTime };
  const harness = openScenario(root, () => clock.now);
  try {
    const result = harness.service.start(workflowSpec());
    if ("error" in result) throw new Error(result.error);
    const { run_id: runId } = result;
    expect(readRun(root, runId).row.pause_payload_json).toBeNull();
    for (const [index, delay] of expectedDelays.entries()) {
      await waitForQuota(harness.service, runId);
      expect(readRun(root, runId).view).toMatchObject({
        attempts: index + 1,
        resume_at: delay,
      });
      expect(harness.calls).toHaveLength(index + 1);
      expect(harness.retries.map((timer) => timer.delay)).toEqual(
        expectedDelays.slice(0, index + 1),
      );
      if (index + 1 < expectedDelays.length) {
        const retry = harness.retries.at(-1);
        if (retry === undefined) throw new Error("missing scheduled retry");
        clock.now += retry.delay;
        retry.fire();
      }
    }
    return { root, runId, clock, harness };
  } catch (error) {
    await harness.close();
    throw error;
  }
}

describe("tentativas duráveis de workflow (#1406)", () => {
  it.each([
    ["registration", undefined],
    ["registration", "alternative"],
    ["progress", undefined],
    ["progress", "alternative"],
  ] as const)(
    "preserva 4 → 5 → 6 após interrupção em %s (pivô %s)",
    async (point, provider) => {
      const root = profile();
      const { runId, clock, harness } = await fourQuotaPauses(root);
      await harness.close();
      const attemptsBefore = readRun(root, runId).view.attempts;
      const interrupted = spawnSync(
        process.execPath,
        [
          "--import",
          import.meta.resolve("tsx"),
          worker,
          root,
          runId,
          String(clock.now),
          point,
          ...(provider === undefined ? [] : [provider]),
        ],
        { encoding: "utf8", timeout: 8_000 },
      );
      expect(interrupted.error).toBeUndefined();
      expect(interrupted.status, interrupted.stderr).toBe(interruptedExitCode);

      const persisted = readRun(root, runId);
      const pivots = provider === undefined ? [] : [{ provider, channel: "operator" }];
      expect(persisted.view).toMatchObject({
        status: "running",
        pause_reason: null,
        resume_at: null,
        checkpoint: null,
        pivots,
      });
      expect(persisted.view.progress).toMatchObject({ done: point === "progress" ? 2 : 0 });

      const fresh = openScenario(root, () => clock.now);
      try {
        // The dead worker's lease is still present. This refusal writes nothing.
        const busy = fresh.service.start(null, {}, { resumeRunId: runId });
        expect(busy).toHaveProperty("error", expect.stringContaining("is being resumed"));
        expect(readRun(root, runId).row).toEqual(persisted.row);
        expect(fresh.calls).toHaveLength(0);

        clock.now += RUN_LEASE_TTL + 1;
        const resumed = fresh.service.start(null, {}, { resumeRunId: runId });
        if ("error" in resumed) throw new Error(resumed.error);
        await waitForQuota(fresh.service, runId);
        const paused = readRun(root, runId).view;
        expect(fresh.calls).toEqual([point === "progress" ? "finish" : "draft"]);
        expect({
          attempts: [attemptsBefore, persisted.view.attempts, paused.attempts],
          retryDelays: fresh.retries.map((timer) => timer.delay),
          resumeAt: paused.resume_at,
        }).toEqual({ attempts: [4, 5, 6], retryDelays: [], resumeAt: null });
        expect(paused.pivots).toEqual(pivots);
      } finally {
        await fresh.close();
      }
    },
    12_000,
  );

  it("segue o atraso progressivo e para de reagendar após a quinta pausa sem queda", async () => {
    const { root, runId, clock, harness } = await fourQuotaPauses(profile());
    try {
      const fifth = harness.retries.at(-1);
      if (fifth === undefined) throw new Error("missing scheduled fifth attempt");
      clock.now += fifth.delay;
      fifth.fire();
      await waitForQuota(harness.service, runId);
      expect(readRun(root, runId).view).toMatchObject({ attempts: 5, resume_at: null });
      expect(harness.calls).toHaveLength(5);
      expect(harness.retries.map((timer) => timer.delay)).toEqual(expectedDelays);
      expect(harness.warnings).toContainEqual(expect.stringContaining("stays paused after 5"));
    } finally {
      await harness.close();
    }
  });

  it("registra a primeira tentativa quando uma spec explícita inicia um ID novo com pivô", async () => {
    const root = profile();
    const harness = openScenario(root, () => initialTime);
    try {
      const runId = "sem-registro-anterior";
      const started = harness.service.start(
        workflowSpec(),
        {},
        {
          resumeRunId: runId,
          routeOverride: { provider: "alternative" },
        },
      );
      if ("error" in started) throw new Error(started.error);
      expect(readRun(root, runId).view).toMatchObject({
        attempts: 1,
        pivots: [{ provider: "alternative", channel: "operator" }],
        status: "running",
      });
      await waitForQuota(harness.service, runId);
    } finally {
      await harness.close();
    }
  });

  it.each([null, JSON.stringify({ pivots: [{ provider: "previous", channel: "operator" }] })])(
    "lê uma execução legada sem attempts (%s)",
    async (payload) => {
      const root = profile();
      const harness = openScenario(root, () => initialTime);
      try {
        const started = harness.service.start(workflowSpec());
        if ("error" in started) throw new Error(started.error);
        const runId = started.run_id;
        await waitForQuota(harness.service, runId);
        // Recreate the old running-row payload, which stored only pivots or SQL NULL.
        harness.database
          .prepare(
            "UPDATE workflow_run_state SET status = 'running', pause_reason = NULL, pause_payload_json = ? WHERE run_id = ?",
          )
          .run(payload, runId);
        const legacy = readRun(root, runId).view;
        expect(legacy.attempts).toBe(0);
        const resumed = harness.service.start(null, {}, { resumeRunId: runId });
        if ("error" in resumed) throw new Error(resumed.error);
        await waitForQuota(harness.service, runId);
        expect(readRun(root, runId).view).toMatchObject({
          attempts: 1,
          pivots: payload === null ? [] : [{ provider: "previous", channel: "operator" }],
          resume_at: 120,
        });
      } finally {
        await harness.close();
      }
    },
  );
});
