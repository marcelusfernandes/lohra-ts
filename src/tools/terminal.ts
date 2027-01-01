import { closeSync, existsSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

import { spawn as spawnPty } from "node-pty";

import { ApprovalManager, approval, detectDangerousCommand } from "./approval.js";
import { jsonNumberKind, type JsonNumberKind } from "./arguments.js";
import { toolActivity } from "./tool-activity.js";
import { toolError, toolResult } from "./envelope.js";
import type { macTaskRoot } from "./terminal-macos-command.js";
import { isMacCommandCancellation, runMacCommand } from "./terminal-macos-run.js";
import { posixShellFault } from "./terminal-shell.js";
import { runWindowsTerminalBridge } from "./terminal-windows.js";
import type { ToolArguments } from "./types.js";

const DEFAULT_TIMEOUT_SECONDS = 30;
const MAX_OUTPUT_CODE_POINTS = 50_000;

export interface TerminalOptions {
  readonly approvalManager?: ApprovalManager;
  readonly mac?: ReturnType<typeof macTaskRoot> & { readonly timeoutMs: number };
  readonly signal?: AbortSignal;
}

function appendBounded(current: string, chunk: string): string {
  let remaining = MAX_OUTPUT_CODE_POINTS - Array.from(current).length;
  if (remaining <= 0) return current;
  let added = "";
  for (const point of chunk) {
    if (remaining === 0) break;
    added += point;
    remaining -= 1;
  }
  return current + added;
}

function readBoundedFile(path: string): string {
  const fd = openSync(path, "r");
  let output = "";
  let failure: string | null = null;
  try {
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(8_192);
    while (Array.from(output).length < MAX_OUTPUT_CODE_POINTS) {
      const bytes = readSync(fd, buffer, 0, buffer.length, null);
      if (bytes === 0) {
        output = appendBounded(output, decoder.end());
        break;
      }
      output = appendBounded(output, decoder.write(buffer.subarray(0, bytes)));
    }
  } catch (error) {
    failure = `read failed: ${errorDetail(error)}`;
  }
  try {
    closeSync(fd);
  } catch (error) {
    const closeFailure = `close failed: ${errorDetail(error)}`;
    failure = failure === null ? closeFailure : `${failure}; ${closeFailure}`;
  }
  if (failure !== null) throw new Error(failure);
  return output;
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function renderArgument(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  return JSON.stringify(value);
}

function timeoutLabel(args: ToolArguments, timeout: unknown, kind?: JsonNumberKind | null): string {
  if (typeof timeout === "boolean") return JSON.stringify(timeout);
  if (typeof timeout === "number") {
    if ((kind ?? jsonNumberKind(args, "timeout")) === "float" && Number.isInteger(timeout)) {
      return timeout.toFixed(1);
    }
    return String(timeout);
  }
  return renderArgument(timeout);
}

function timeoutMilliseconds(timeout: unknown): number | null {
  if (timeout === null) return null;
  if (typeof timeout === "boolean") return Number(timeout) * 1000;
  if (typeof timeout === "number") return Math.max(0, timeout * 1000);
  throw new TypeError(`invalid timeout: ${renderArgument(timeout)}`);
}

function quotePosix(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function quoteWindows(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

export function terminalShellInvocation(
  command: string,
  stdoutPath: string,
  stderrPath: string,
  platform: NodeJS.Platform = process.platform,
): Readonly<{ executable: string; args: string | string[] }> {
  if (platform === "win32") {
    const executable = process.env.ComSpec ?? "cmd.exe";
    const wrapped = `(${command}) 1>${quoteWindows(stdoutPath)} 2>${quoteWindows(stderrPath)}`;
    const source = import.meta.url.endsWith(".ts");
    const launcher = new URL(
      source ? "./terminal-windows-utf8.ts" : "./terminal-windows-utf8.js",
      import.meta.url,
    );
    const args = source ? ["--import", import.meta.resolve("tsx")] : [];
    args.push(fileURLToPath(launcher), executable, `/d /s /c ${wrapped}`, `${stdoutPath}.fault`);
    return { executable: process.execPath, args };
  }
  const executable = process.env.SHELL ?? "/bin/sh";
  // O delimitador de um heredoc e o fim de um comentário precisam da linha inteira.
  const wrapped = `(${command}\n) 1>${quotePosix(stdoutPath)} 2>${quotePosix(stderrPath)}`;
  return { executable, args: ["-lc", wrapped] };
}

export async function terminalTool(
  args: ToolArguments,
  options: TerminalOptions = {},
): Promise<string> {
  const activity = toolActivity(args);
  const command = args.command;
  if (!command || typeof command !== "string") {
    activity?.finish("failed", "terminal");
    return toolError("missing required argument 'command' (string)");
  }
  const approvalManager = options.approvalManager ?? approval;
  if (!approvalManager.require(command)) {
    // No mode of this runtime prompts a human for approval (issue #577): the
    // refusal below is the dangerous-command policy denying by itself, not a
    // person who declined. It is final for this session -- report the
    // blocker instead of rephrasing or retrying the same command.
    // ApprovalManager.require() only returns false for a command
    // detectDangerousCommand() itself flagged, so this call always finds one.
    const dangerous = detectDangerousCommand(command);
    if (dangerous === null) {
      throw new Error(
        `dangerous-command policy denied a command detectDangerousCommand() does not flag: ${command}`,
      );
    }
    activity?.finish("refused", "terminal");
    return toolError(`command refused by the dangerous-command policy (${dangerous.description})`, {
      command,
      refusal: "final",
    });
  }

  if (options.mac !== undefined) {
    const { root, verify, timeoutMs } = options.mac;
    const cwd = args.cwd;
    if (cwd != null && typeof cwd !== "string") {
      activity?.finish("failed", "terminal");
      return toolError("invalid macOS command cwd");
    }
    try {
      verify();
      activity?.start("terminal");
      const { stdout, stderr, exitCode } = await runMacCommand({
        root,
        command,
        timeoutMs,
        ...(cwd == null ? {} : { cwd }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      return toolResult(undefined, { stdout, stderr, exit_code: exitCode });
    } catch (error) {
      activity?.finish(isMacCommandCancellation(error) ? "cancelled" : "failed", "terminal");
      return toolError(errorDetail(error), { command });
    }
  }

  return process.platform === "win32"
    ? runWindowsTerminalBridge(args, options.signal === undefined ? {} : { signal: options.signal })
    : executeTerminalPty(args);
}

// Internal PTY executor. The public terminalTool keeps the approval boundary above.
export async function executeTerminalPty(
  args: ToolArguments,
  timeoutKind?: JsonNumberKind | null,
): Promise<string> {
  const command = args.command;
  if (!command || typeof command !== "string") {
    return toolError("missing required argument 'command' (string)");
  }
  const timeout = Object.hasOwn(args, "timeout") ? args.timeout : DEFAULT_TIMEOUT_SECONDS;
  const timeoutMs = timeoutMilliseconds(timeout);
  let cwd = args.cwd === undefined || args.cwd === null ? undefined : renderArgument(args.cwd);

  if (process.platform !== "win32") {
    // node-pty also sets PWD from cwd. Use the same absolute path for the
    // shell check and spawn, without collapsing `..` after symlinks.
    if (cwd === undefined || cwd === "." || cwd === "") {
      cwd = process.cwd();
    } else if (!isAbsolute(cwd)) {
      cwd = `${process.cwd()}/${cwd}`;
    }
    const shell = process.env.SHELL ?? "/bin/sh";
    const fault = posixShellFault(shell, cwd, process.env.PATH, process.platform);
    if (fault !== null) {
      toolActivity(args)?.finish("failed", "terminal");
      return toolError(`could not run command: ${shell}: ${fault}`, { command });
    }
  }

  const captureRoot = mkdtempSync(join(tmpdir(), "lohra-terminal-"));
  const stdoutPath = join(captureRoot, "stdout");
  const stderrPath = join(captureRoot, "stderr");
  const invocation = terminalShellInvocation(command, stdoutPath, stderrPath);

  return await new Promise<string>((resolve) => {
    let ptyOutput = "";
    let timedOut = false;
    let settled = false;
    let killRequested = false;
    let child;
    try {
      toolActivity(args)?.start("terminal");
      child = spawnPty(invocation.executable, invocation.args, {
        cwd: cwd ?? process.cwd(),
        env: process.env,
        cols: 80,
        rows: 24,
        name: "xterm-256color",
      });
    } catch (error) {
      let message = `could not run command: ${errorDetail(error)}`;
      try {
        rmSync(captureRoot, { recursive: true, force: true });
      } catch (cleanupError) {
        message += `; capture cleanup failed: ${errorDetail(cleanupError)}`;
      }
      resolve(toolError(message, { command }));
      return;
    }
    const dataSubscription = child.onData((chunk) => {
      ptyOutput = appendBounded(ptyOutput, chunk);
    });
    let timer: NodeJS.Timeout | null = null;
    let exitWatchdog: NodeJS.Timeout | null = null;
    let exitSubscription: { dispose(): void } | null = null;
    const finish = (
      event: { exitCode: number; signal?: number } | null,
      lifecycleFailure?: string,
    ): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (exitWatchdog !== null) clearTimeout(exitWatchdog);
      const failures = lifecycleFailure === undefined ? [] : [lifecycleFailure];
      const attempt = (label: string, action: () => void): void => {
        try {
          action();
        } catch (error) {
          failures.push(`${label}: ${errorDetail(error)}`);
        }
      };
      attempt("data listener cleanup failed", () => {
        dataSubscription.dispose();
      });
      const subscription = exitSubscription;
      if (subscription !== null) {
        attempt("exit listener cleanup failed", () => {
          subscription.dispose();
        });
      }
      let stdout = "";
      let stderr = ptyOutput;
      const faultPath = `${stdoutPath}.fault`;
      if (process.platform === "win32" && existsSync(faultPath)) {
        attempt("launcher fault read failed", () => {
          failures.push(`could not run command: ${readBoundedFile(faultPath)}`);
        });
      }
      if (existsSync(stdoutPath)) {
        attempt("stdout capture read failed", () => {
          stdout = readBoundedFile(stdoutPath);
        });
      }
      if (existsSync(stderrPath)) {
        attempt("stderr capture read failed", () => {
          stderr = readBoundedFile(stderrPath);
        });
      }
      // node-pty closes the ConPTY socket on natural exit but retains its
      // output worker. kill() after onExit disposes that worker as well.
      if (process.platform === "win32" && !killRequested) {
        killRequested = true;
        attempt("PTY cleanup failed", () => {
          child.kill();
        });
      }
      attempt("capture cleanup failed", () => {
        rmSync(captureRoot, { recursive: true, force: true });
      });
      // On POSIX node-pty can report exitCode 0 when the shell died by signal.
      const signal = event?.signal ?? 0;
      const details = signal === 0 ? { command } : { command, signal };
      if (signal !== 0) failures.push(`PTY terminated by signal ${String(signal)}`);
      if (timedOut) {
        const cause = failures.length === 0 ? "" : `; ${failures.join("; ")}`;
        resolve(
          toolError(
            `command timed out after ${timeoutLabel(args, timeout, timeoutKind)}s${cause}`,
            details,
          ),
        );
        return;
      }
      const exitCode = event?.exitCode ?? null;
      if (failures.length > 0 || exitCode === null) {
        resolve(toolError(`could not finish command: ${failures.join("; ")}`, details));
        return;
      }
      resolve(toolResult(undefined, { stdout, stderr, exit_code: exitCode }));
    };
    exitSubscription = child.onExit(finish);
    if (timeoutMs !== null) {
      timer = setTimeout(() => {
        timedOut = true;
        killRequested = true;
        try {
          child.kill();
        } catch (error) {
          finish(null, `PTY termination failed: ${errorDetail(error)}`);
          return;
        }
        if (!settled) {
          exitWatchdog = setTimeout(() => {
            finish(null, "PTY did not exit after termination");
          }, 5_000);
        }
      }, timeoutMs);
    }
  });
}
