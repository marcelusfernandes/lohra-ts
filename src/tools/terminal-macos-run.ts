import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

import { prepareMacCommand, PROBE, SANDBOX, type MacCommand } from "./terminal-macos-command.js";
import { MAC_SUPERVISOR } from "./terminal-macos-supervisor.js";

export interface MacRun extends MacCommand {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  /** O eval revalida os dados imediatamente antes do despacho. */
  readonly evaluation?: {
    readonly driver: string;
    readonly beforeDispatch: (effective: {
      command: string;
      cwd: string;
      driver: string;
      timeoutMs: number;
      signal: AbortSignal | undefined;
    }) => void;
  };
}

export interface MacOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly truncated: boolean;
}

const CLEANUP_NS = 1_000_000_000n;
const OUTPUT_BYTES = 50_000;
const GROUP_PROBE = String.raw`
use POSIX;
getpgrp == getppid or die "unexpected supervisor group";
POSIX::setsid() == -1 && $!{EPERM} or die "setsid not denied";
!defined(POSIX::setpgid(0,0)) && $!{EPERM} or die "setpgid not denied";
print "supported\n";`;
const SPAWN_PROBE = `
const { spawnSync } = require("node:child_process");
for (const detached of [false, true]) {
  const p = spawnSync(process.execPath, ["-e", "process.exit(0)"], {
    detached, stdio:"pipe", maxBuffer:4096, timeout:500, killSignal:"SIGKILL"
  });
  assert.equal(p.error?.code,"EPERM");
}`;

const EVALUATION_PROBE = `
assert.throws(()=>fs.readdirSync(require("node:path").dirname(process.cwd())),{code:"EPERM"});
assert.throws(()=>fs.accessSync(process.argv[2], fs.constants.W_OK),{code:"EPERM"});`;

function capture() {
  const bytes = Buffer.alloc(OUTPUT_BYTES);
  let used = 0;
  let truncated = false;
  return {
    append: (chunk: Buffer) => {
      const copied = chunk.copy(bytes, used);
      used += copied;
      if (copied < chunk.length) truncated = true;
    },
    read() {
      const data = bytes.subarray(0, used);
      return truncated ? new StringDecoder("utf8").write(data) : data.toString();
    },
    get truncated() {
      return truncated;
    },
  };
}

// Após a coleta só consultamos existência. Um grupo reaproveitado atrasa
// ou reprova a confirmação, mas nunca recebe TERM/KILL deste processo.
function groupStatus(pid: number): "visible" | "absent" | "EPERM" {
  try {
    process.kill(-pid, 0);
    return "visible";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "absent";
    if (code === "EPERM") return "EPERM";
    throw error;
  }
}

type Report =
  | "ready"
  | { kind: "error"; message: string }
  | { kind: "exit"; code: number | null; signal: string | null };

// Conserve o primeiro motivo sem depender do texto do supervisor. O erro
// entregue continua sendo um Error comum, sem campos ou símbolos extras.
const cancellation = Symbol("cancellation");
type Failure = string | typeof cancellation;
const cancelled = new WeakSet<object>();

export function isMacCommandCancellation(error: unknown): boolean {
  return typeof error === "object" && error !== null && cancelled.has(error);
}

function commandError(failure: Failure | undefined, detail?: string): Error {
  const cause = failure === cancellation ? "command cancelled" : failure;
  const cleanupError = detail && "macOS cleanup failed: " + detail;
  const message = [cause, cleanupError].filter(Boolean).join("; ");
  const error = new Error(message || "macOS supervisor returned no command status");
  if (failure === cancellation && detail === undefined) cancelled.add(error);
  return error;
}

/** O chamador escolhe o prazo, a raiz e o comando já autorizado. */
export async function runMacCommand(options: MacRun): Promise<MacOutput> {
  const { timeoutMs, signal, evaluation } = options;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new Error("invalid macOS command timeout");
  }
  const deadline = process.hrtime.bigint() + BigInt(timeoutMs) * 1_000_000n;
  const timeout = `command timed out after ${String(timeoutMs)}ms`;
  function interruption(): Failure | undefined {
    if (signal?.aborted) return cancellation;
    return process.hrtime.bigint() >= deadline ? timeout : undefined;
  }
  const driver = evaluation?.driver;
  const { args, cwd, env, command, verify } = prepareMacCommand(options, "supervised", driver);
  const fault = interruption();
  if (fault) throw commandError(fault);

  const helper = spawn(process.execPath, ["-e", MAC_SUPERVISOR], {
    cwd: "/",
    env: { NODE_V8_COVERAGE: undefined },
    detached: true,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  return await new Promise<MacOutput>((resolve, reject) => {
    const stdout = capture();
    const stderr = capture();
    let dispatched = false;
    let finished = false;
    let killed = false;
    let closed = false;
    let stdoutClosed = false;
    let stderrClosed = false;
    let exitCode: number | null = null;
    let failure: Failure | undefined;
    let cleanupUntil: bigint | undefined;
    let lastGroupStatus: ReturnType<typeof groupStatus> | undefined;
    const timer = setInterval(check, 25);
    function cleanup() {
      cleanupUntil ??= process.hrtime.bigint() + CLEANUP_NS;
    }
    function stop(reason: Failure) {
      failure ??= reason;
      cleanup();
      if (helper.connected) helper.disconnect();
    }
    function abort() {
      stop(cancellation);
    }
    function done(detail?: string) {
      if (finished) return;
      finished = true;
      clearInterval(timer);
      signal?.removeEventListener("abort", abort);
      if (detail) {
        if (helper.connected) helper.disconnect();
        helper.stdout?.destroy();
        helper.stderr?.destroy();
        helper.unref();
      }
      failure ??= interruption();
      if (failure || detail || exitCode === null) {
        reject(commandError(failure, detail));
        return;
      }
      resolve({
        stdout: stdout.read(),
        stderr: stderr.read(),
        exitCode,
        truncated: stdout.truncated || stderr.truncated,
      });
    }
    function check() {
      if (finished) return;
      const cause = interruption();
      if (cause && !failure) stop(cause);
      if (cleanupUntil !== undefined && process.hrtime.bigint() >= cleanupUntil) {
        const detail = lastGroupStatus === "EPERM" ? " (EPERM)" : "";
        done("group termination not confirmed in 1000ms" + detail);
        return;
      }
      // No Node 22, desconectar o IPC pelo pai pode suprimir "close" do
      // ChildProcess. Neste caminho de erro exigimos exit com SIGKILL e
      // os dois "close" individuais antes de consultar o grupo.
      if (!closed && !(failure && killed && stdoutClosed && stderrClosed)) return;
      if (!killed || !helper.pid || helper.pid <= 1) {
        done("unexpected supervisor exit: " + stderr.read().slice(0, 1024));
        return;
      }
      try {
        // Visível ou inconclusivo: o mesmo timer confere de novo até cleanupUntil.
        lastGroupStatus = groupStatus(helper.pid);
        if (lastGroupStatus === "absent") done();
      } catch (error) {
        done(String(error));
      }
    }
    helper.stdout?.on("data", stdout.append);
    helper.stderr?.on("data", stderr.append);
    function failed(error: Error) {
      stop(error.message);
    }
    helper.stdout?.on("error", failed);
    helper.stderr?.on("error", failed);
    helper.on("error", failed);
    helper.stdout?.once("close", () => {
      stdoutClosed = true;
      check();
    });
    helper.stderr?.once("close", () => {
      stderrClosed = true;
      check();
    });
    helper.on("disconnect", cleanup);
    helper.on("exit", (_code, signal) => {
      killed = signal === "SIGKILL";
      cleanup();
      check();
    });
    helper.on("close", () => {
      closed = true;
      check();
    });
    helper.on("message", (report: Report) => {
      if (finished || failure) return;
      if (report === "ready") {
        try {
          if (evaluation && driver !== undefined)
            evaluation.beforeDispatch({ command, cwd, driver, timeoutMs, signal });
          verify();
          const cause = interruption();
          if (cause) {
            stop(cause);
            return;
          }
          dispatched = true;
          helper.send({ command });
        } catch (error) {
          stop(String(error));
        }
        return;
      }
      cleanup();
      if (report.kind === "error") {
        failure = report.message;
      } else if (dispatched && report.signal === null && report.code !== null) {
        exitCode = report.code;
      } else {
        failure = "macOS command terminated by signal " + String(report.signal);
      }
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (helper.pid === undefined) return; // erro assíncrono do spawn
    if (!helper.stdout || !helper.stderr) {
      stop("macOS supervisor requires output pipes");
      return;
    }
    try {
      helper.send({
        file: SANDBOX,
        args,
        cwd,
        env,
        until: String(deadline),
        checks: [
          ["/usr/bin/perl", "-T", "-e", GROUP_PROBE],
          evaluation
            ? [
                process.execPath,
                "-e",
                PROBE + SPAWN_PROBE + EVALUATION_PROBE,
                cwd,
                evaluation.driver,
              ]
            : [process.execPath, "-e", PROBE + SPAWN_PROBE, cwd],
        ],
      });
    } catch (error) {
      stop(String(error));
    }
  });
}
