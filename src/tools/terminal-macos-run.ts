import type { MacCommand } from "./terminal-macos-command.js";

export interface MacRun extends MacCommand {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export interface MacOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly truncated: boolean;
}

export function runMacCommand(_options: MacRun): Promise<MacOutput> {
  throw new Error("not implemented: runMacCommand");
}
