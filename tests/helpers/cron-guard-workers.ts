import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { CLOSE_MS, RESULT_MS, START_MS } from "./cron-guard-protocol.js";

const tsxLoader = import.meta.resolve("tsx");

export function contentionTimeout(processes: 2 | 3): number {
  return processes * (START_MS + CLOSE_MS) + RESULT_MS + 1_000;
}

function start(root: string, label: string, worker: string, ...args: string[]) {
  const child = spawn(process.execPath, ["--import", tsxLoader, worker, ...args], {
    cwd: root,
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      LOHRA_HOME: join(root, "lohra"),
      CODEX_HOME: join(root, "codex"),
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const output = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk: Buffer) => (output.stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (output.stderr += chunk.toString("utf8")));

  // Registre o fechamento no spawn. Um filho rápido pode sair antes da primeira consulta.
  let closed = false;
  let failure: Error | undefined;
  child.once("error", (error) => {
    failure = error;
  });
  child.once("close", () => {
    closed = true;
  });

  async function waitFor(stage: string, ready: () => boolean, timeoutMs = START_MS) {
    const deadline = performance.now() + timeoutMs;
    while (!ready()) {
      if (closed || failure || performance.now() >= deadline) {
        const reason = closed ? "closed early" : `timeout (${String(timeoutMs)} ms)`;
        throw new Error(
          `worker ${label} pid=${String(child.pid)} ${stage}: ${failure?.message ?? reason}; ` +
            `exit=${String(child.exitCode)} signal=${String(child.signalCode)} ` +
            `stdout=${JSON.stringify(output.stdout)} stderr=${output.stderr}`,
          { cause: failure },
        );
      }
      await sleep(20);
    }
    if (failure) throw failure;
  }

  function guardResult() {
    return waitFor("guard result", () => /^GUARD_RESULT \S+\n/mu.test(output.stdout), RESULT_MS);
  }

  async function close() {
    await waitFor("close", () => closed, CLOSE_MS);
    return child.exitCode;
  }

  return { child, output, waitFor, guardResult, close };
}

export function cronGuardWorkers() {
  const roots: string[] = [];
  const workers: ReturnType<typeof start>[] = [];

  function fixture(prefix: string) {
    const root = mkdtempSync(join(tmpdir(), prefix));
    roots.push(root);
    return root;
  }

  function launch(...args: Parameters<typeof start>) {
    const worker = start(...args);
    workers.push(worker);
    return worker;
  }

  async function cleanup() {
    try {
      const results = await Promise.allSettled(
        workers.splice(0).map(async ({ child, close }) => {
          if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
          }
          await close();
        }),
      );
      const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason as unknown] : [],
      );
      if (errors.length > 0) throw new AggregateError(errors, "cron worker cleanup failed");
    } finally {
      for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    }
  }

  return { fixture, launch, cleanup };
}
