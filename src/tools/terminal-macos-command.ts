import type { ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";

export interface MacCommand {
  readonly root: string;
  readonly cwd?: string;
  readonly command: string;
}

export function launchMacCommand(
  _options: MacCommand,
): ChildProcessByStdio<null, Readable, Readable> {
  throw new Error("not implemented: launchMacCommand");
}
