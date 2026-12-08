import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { executeTerminalPty } from "../src/tools/terminal.js";
import { defaultExecPath, posixShellFault } from "../src/tools/terminal-shell.js";

// Issue #1132: PATH ausente (undefined) é diferente de PATH definido. Ausente,
// o execvp(3) usa a busca padrão da plataforma; definido, restrito ou vazio,
// nada é acrescentado.
interface Result {
  readonly error?: string;
  readonly stdout?: string;
  readonly exit_code?: number;
}

describe.skipIf(process.platform === "win32")("terminal: PATH ausente", () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function workspace(): string {
    const dir = mkdtempSync(join(tmpdir(), "lohra-shell-path-"));
    dirs.push(dir);
    return dir;
  }

  function captures(dir: string): string[] {
    return readdirSync(dir).filter((name) => name.startsWith("lohra-terminal-"));
  }

  // `path: undefined` removes PATH from the environment.
  async function run(
    tmp: string,
    shell: string,
    path: string | undefined,
    cwd?: string,
  ): Promise<Result> {
    vi.stubEnv("TMPDIR", tmp);
    vi.stubEnv("SHELL", shell);
    vi.stubEnv("PATH", path);
    const args = cwd === undefined ? { command: "printf OUT" } : { command: "printf OUT", cwd };
    return JSON.parse(await executeTerminalPty(args)) as Result;
  }

  it("runs SHELL=sh found by the platform default search when PATH is absent", async () => {
    const tmp = workspace();
    const result = await run(tmp, "sh", undefined);
    expect(result.error).toBeUndefined();
    expect(result.exit_code).toBe(0);
    expect(result.stdout).toBe("OUT");
  });

  it("names a missing shell and leaves no capture when PATH is absent", async () => {
    const tmp = workspace();
    const result = await run(tmp, "lohra-no-such-shell", undefined);
    expect(result.error).toBe("could not run command: lohra-no-such-shell: not found in PATH");
    expect(captures(tmp)).toEqual([]);
  });

  it("does not fall back to the default search when PATH is defined and restrictive", async () => {
    const tmp = workspace();
    const empty = join(workspace(), "empty");
    mkdirSync(empty);
    const result = await run(tmp, "sh", empty);
    expect(result.error).toBe("could not run command: sh: not found in PATH");
    expect(captures(tmp)).toEqual([]);
  });

  it("treats PATH='' as the child's directory only", async () => {
    const tmp = workspace();
    const without = workspace();
    const refused = await run(tmp, "sh", "", without);
    expect(refused.error).toBe("could not run command: sh: not found in PATH");
    expect(captures(tmp)).toEqual([]);

    const withSh = workspace();
    symlinkSync("/bin/sh", join(withSh, "sh"));
    const ran = await run(tmp, "sh", "", withSh);
    expect(ran.error).toBeUndefined();
    expect(ran.stdout).toBe("OUT");
  });

  it("chooses the default search list by platform", () => {
    expect(defaultExecPath("darwin")).toBe("/usr/bin:/bin");
    expect(defaultExecPath("linux")).toBe("/bin:/usr/bin");
    expect(defaultExecPath("freebsd")).toBe("/bin:/usr/bin");
  });

  it("uses the injected platform's default search only when PATH is absent", () => {
    // `sh` lives in /bin on every supported host; both lists contain it.
    expect(posixShellFault("sh", "/", undefined, "darwin")).toBeNull();
    expect(posixShellFault("sh", "/", undefined, "linux")).toBeNull();
    expect(posixShellFault("lohra-no-such-shell", "/", undefined, "linux")).toBe(
      "not found in PATH",
    );
    expect(posixShellFault("sh", "/", "/lohra-nonexistent", "linux")).toBe("not found in PATH");
  });
});
