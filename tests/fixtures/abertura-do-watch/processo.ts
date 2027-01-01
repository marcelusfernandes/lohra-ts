import { spawn } from "node:child_process";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";

export function environment(home: string) {
  return { PATH: process.env.PATH, HOME: home, LOHRA_HOME: join(home, "lohra") };
}

export function launch(
  home: string,
  args: readonly string[],
  extra: NodeJS.ProcessEnv,
  cleanup: (() => Promise<void>)[],
) {
  const startedAtMs = Date.now();
  const started = performance.now();
  const child = spawn(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), resolve("src/cli.ts"), ...args],
    { cwd: home, env: { ...environment(home), ...extra }, stdio: ["ignore", "pipe", "pipe"] },
  );
  const stdout: { text: string; arrivedAtMs: number; fromLaunchMs: number }[] = [];
  let stderr = "";
  createInterface({ input: child.stdout }).on("line", (text: string) => {
    stdout.push({ text, arrivedAtMs: Date.now(), fromLaunchMs: performance.now() - started });
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const done = once(child, "close");
  cleanup.push(async () => {
    child.kill("SIGKILL");
    await done;
  });
  return { child, done, startedAtMs, stdout, stderr: () => stderr };
}

export async function waitFor<T>(get: () => T | undefined, describe: () => string): Promise<T> {
  const deadline = performance.now() + 7_000;
  for (;;) {
    const value = get();
    if (value !== undefined) return value;
    if (performance.now() > deadline) throw new Error(describe());
    await pause(15);
  }
}
