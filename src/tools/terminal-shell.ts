import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

// node-pty does not report a missing shell the same way everywhere: Linux
// prints `execvp(3) failed.` on the PTY, but the macOS spawn-helper exits 1
// without a word (issue #1128). Resolving the executable before the spawn gives
// every POSIX platform the same `could not run command:` contract as win32.

function errorCode(error: unknown): string {
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return error instanceof Error ? error.message : String(error);
}

// Returns null for a regular, executable file; otherwise the cause.
function executableFault(path: string): string | null {
  try {
    accessSync(path, constants.X_OK);
    if (!statSync(path).isFile()) return "not a regular file";
    return null;
  } catch (error) {
    const code = errorCode(error);
    return code === "ENOENT"
      ? "ENOENT: no such file or directory"
      : code === "EACCES"
        ? "EACCES: permission denied"
        : code;
  }
}

/**
 * Checks that the POSIX `shell` can be executed. `null` means it can; a string
 * is the cause, ready to follow `could not run command: <shell>: `.
 */
export function posixShellFault(
  shell: string,
  pathVariable: string | undefined = process.env.PATH,
): string | null {
  if (shell.includes("/")) return executableFault(shell);
  for (const directory of (pathVariable ?? "").split(delimiter)) {
    if (directory === "") continue;
    if (executableFault(join(directory, shell)) === null) return null;
  }
  return "not found in PATH";
}
