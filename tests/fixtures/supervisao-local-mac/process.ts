import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, vi } from "vitest";

import type { localFixture } from "./profile.js";
import { witnessMarker, type TestPhase } from "./witness-marker.js";

type Fixture = ReturnType<typeof localFixture>;
const entry = fileURLToPath(new URL("../../../src/cli.ts", import.meta.url));
const readerEntry = fileURLToPath(new URL("./reader.ts", import.meta.url));
const witness = fileURLToPath(new URL("./witness.ts", import.meta.url));

interface ProcessOptions {
  readonly provider?: string;
  readonly afterReceipt?: boolean;
  readonly holdAt?: TestPhase;
  readonly waitMs?: number;
}

export function startCli(
  test: Fixture,
  args: readonly string[],
  {
    provider = "http://127.0.0.1:1",
    afterReceipt = false,
    holdAt,
    waitMs = 0,
  }: ProcessOptions = {},
) {
  const script = ["--import", import.meta.resolve("tsx"), "--import", witness, entry];
  const child = spawn(process.execPath, [...script, ...args], {
    cwd: test.cwd,
    env: {
      ...test.environment,
      PATH: process.env.PATH ?? "",
      SHELL: "/bin/sh",
      TMPDIR: test.root,
      CODEX_HOME: join(test.root, "codex"),
      LOHRA_NO_WIZARD: "1",
      LOHRA_PROVIDER_BASE_URL: provider + "/v1",
      LOHRA_OLLAMA_CONNECT_URL: provider + "/tags",
      LOHRA_TEST_TARGET: test.file,
      LOHRA_TEST_CLI: entry,
      LOHRA_TEST_WRITES: join(test.root, "writes"),
      LOHRA_TEST_PARENT: String(process.pid),
      LOHRA_TEST_ROOT: test.root,
      LOHRA_TEST_WAIT_MS: String(waitMs),
      ...(holdAt ? { LOHRA_TEST_HOLD_PHASE: holdAt } : {}),
      LOHRA_TEST_PROFILE_DB: join(test.environment.LOHRA_HOME, "state.db"),
      LOHRA_TEST_AFTER_RECEIPT: afterReceipt ? "1" : "0",
    },
    timeout: 12_000,
    killSignal: "SIGKILL",
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf-8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf-8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const done = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
  });
  return { child, done };
}

export function startSupervisor(
  test: Fixture,
  args: readonly string[],
  options: Pick<ProcessOptions, "provider" | "holdAt"> = {},
) {
  const wait = args.indexOf("--wait-ms");
  return startCli(test, ["supervise", ...args, "--json", "--session", test.session], {
    ...options,
    waitMs: wait === -1 ? 0 : Number(args[wait + 1]),
  });
}

export async function waiting(
  test: Fixture,
  process: ReturnType<typeof startCli>,
  phase: TestPhase = "idle_wait",
) {
  try {
    await vi.waitFor(
      () => {
        const pid = process.child.pid ?? -1;
        expect(existsSync(witnessMarker(test.root, phase, pid))).toBe(true);
        const row = test.database
          .prepare(
            `SELECT a.started, a.outcome, c.pid FROM chat_supervision_attempts a
           JOIN chat_effects c ON a.session_id = c.session_id AND a.fence = c.holder ORDER BY a.rowid DESC`,
          )
          .get();
        expect(row).toMatchObject({
          started: 0n,
          outcome: null,
          pid: BigInt(pid),
        });
      },
      { timeout: 4_000, interval: 10 },
    );
  } catch (error) {
    if (process.child.exitCode === null && process.child.signalCode === null) throw error;
    const result = await process.done;
    throw new Error("process exited before waiting: " + result.stdout + result.stderr, {
      cause: error,
    });
  }
}

export async function phaseTime(
  test: Fixture,
  process: ReturnType<typeof startCli>,
  phase: TestPhase,
) {
  const marker = witnessMarker(test.root, phase, process.child.pid ?? -1);
  return vi.waitFor(
    () => {
      const time = Number(readFileSync(marker, "utf-8"));
      expect(time).toBeGreaterThan(0);
      return time;
    },
    { timeout: 5_000 },
  );
}

export async function openReader(test: Fixture) {
  const reader = fork(
    readerEntry,
    [join(test.environment.LOHRA_HOME, "state.db"), String(process.pid)],
    {
      execArgv: ["--import", import.meta.resolve("tsx")],
      env: test.environment,
      cwd: test.root,
      timeout: 12_000,
      killSignal: "SIGKILL",
    },
  );
  const closed = once(reader, "exit");
  try {
    const started = await Promise.race([
      once(reader, "message"),
      closed.then(() => {
        throw new Error("reader exited before opening transaction");
      }),
    ]);
    expect(started[0]).toMatchObject({ reserved: 1 });
  } catch (error) {
    reader.kill("SIGKILL");
    await closed;
    throw error;
  }
  return async () => {
    if (reader.connected) reader.send("release");
    await closed;
  };
}

export async function localProvider() {
  const calls: string[] = [];
  let allowWrite = false;
  const server = createServer((request, response) => {
    if (request.method !== "POST") {
      request.resume();
      response.setHeader("content-type", "application/json");
      response.end('{"models":[]}');
      return;
    }
    calls.push(request.url ?? "");
    request.resume();
    response.setHeader("content-type", "application/json");
    if (!allowWrite) {
      response.statusCode = 400;
      response.end('{"error":"synthetic provider failure"}');
      return;
    }
    response.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "first-write",
                  type: "function",
                  function: {
                    name: "write_file",
                    arguments: JSON.stringify({
                      path: "resultado.json",
                      content: '{"total":2,"soma":69}',
                    }),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 7, completion_tokens: 2 },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing loopback port");
  return {
    calls,
    url: "http://127.0.0.1:" + String(address.port),
    allowWrite(value: boolean) {
      allowWrite = value;
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
  };
}
