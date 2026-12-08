import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute } from "node:path";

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
 * The search list execvp(3) uses when PATH is absent from the environment
 * (not when it is set, restricted or empty). macOS: `_PATH_DEFPATH` in
 * `<paths.h>`, "/usr/bin:/bin". glibc: `confstr(_CS_PATH)`, "/bin:/usr/bin".
 * musl uses "/usr/local/bin:/bin:/usr/bin"; out of scope (issue #1132).
 */
export function defaultExecPath(platform: NodeJS.Platform): string {
  return platform === "darwin" ? "/usr/bin:/bin" : "/bin:/usr/bin";
}

/**
 * Checks that the POSIX `shell` can be executed. `null` means it can; a string
 * is the cause, ready to follow `could not run command: <shell>: `.
 *
 * node-pty does chdir(cwd) in the child before execvp, so a relative shell and
 * relative or empty PATH entries resolve from `childDirectory`. Paths are only
 * concatenated, never normalised: `path.join`/`resolve` collapse `..` in the
 * text, but the kernel follows symlinks before `..`.
 */
export function posixShellFault(
  shell: string,
  childDirectory: string,
  // No default: an explicit `undefined` means PATH is absent.
  pathVariable: string | undefined,
  platform: NodeJS.Platform,
): string | null {
  if (shell.includes("/")) {
    return executableFault(isAbsolute(shell) ? shell : `${childDirectory}/${shell}`);
  }
  const searchPath = pathVariable ?? defaultExecPath(platform);
  for (const entry of searchPath.split(delimiter)) {
    // An empty entry means the child's directory, as in execvp(3).
    const directory = entry === "" ? childDirectory : entry;
    const base = isAbsolute(directory) ? directory : `${childDirectory}/${directory}`;
    if (executableFault(`${base}/${shell}`) === null) return null;
  }
  return "not found in PATH";
}
