import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { executeTerminalPty } from "../src/tools/terminal.js";

// Issue #1131: o node-pty faz chdir(cwd) no filho antes do execvp; a verificação
// do shell precisa consultar a mesma pasta, não a do processo pai.
interface Result {
  readonly error?: string;
  readonly stdout?: string;
  readonly exit_code?: number;
}

describe.skipIf(process.platform === "win32")("terminal: shell relativo ao cwd do filho", () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function workspace(): string {
    const dir = mkdtempSync(join(tmpdir(), "lohra-shell-cwd-"));
    dirs.push(dir);
    return dir;
  }

  // Deeper than process.cwd(): the `..` run of a path relative to the parent
  // then cannot clamp at the root and land on the absolute location.
  function deepWorkspace(): string {
    const depth = process.cwd().split(sep).length + 1;
    const dir = join(workspace(), ...Array.from({ length: depth }, () => "d"));
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  // dir/tools/mysh -> /bin/sh
  function withTools(dir: string): void {
    mkdirSync(join(dir, "tools"));
    symlinkSync("/bin/sh", join(dir, "tools", "mysh"));
  }

  function captures(dir: string): string[] {
    return readdirSync(dir).filter((name) => name.startsWith("lohra-terminal-"));
  }

  async function run(
    tmp: string,
    shell: string,
    cwd: string | undefined,
    path?: string,
  ): Promise<Result> {
    vi.stubEnv("TMPDIR", tmp);
    vi.stubEnv("SHELL", shell);
    if (path !== undefined) vi.stubEnv("PATH", path);
    const args = cwd === undefined ? { command: "printf OUT" } : { command: "printf OUT", cwd };
    return JSON.parse(await executeTerminalPty(args)) as Result;
  }

  it("runs a relative SHELL that exists only in the child's cwd", async () => {
    const tmp = workspace();
    const cwd = workspace();
    withTools(cwd);
    const result = await run(tmp, "./tools/mysh", cwd);
    expect(result.error).toBeUndefined();
    expect(result.stdout).toBe("OUT");
    expect(result.exit_code).toBe(0);
  });

  it("resolves a relative cwd argument against the parent before checking the shell", async () => {
    const tmp = workspace();
    const cwd = workspace();
    withTools(cwd);
    const result = await run(tmp, "./tools/mysh", relative(process.cwd(), cwd));
    expect(result.error).toBeUndefined();
    expect(result.stdout).toBe("OUT");
  });

  it("finds a bare shell name through a relative PATH directory of the child", async () => {
    const tmp = workspace();
    const cwd = workspace();
    withTools(cwd);
    const result = await run(tmp, "mysh", cwd, "tools:/usr/bin:/bin");
    expect(result.error).toBeUndefined();
    expect(result.stdout).toBe("OUT");
    expect(result.exit_code).toBe(0);
  });

  it("treats an empty PATH component as the child's cwd", async () => {
    const tmp = workspace();
    const cwd = workspace();
    symlinkSync("/bin/sh", join(cwd, "mysh"));
    const viaEmpty = await run(tmp, "mysh", cwd, "");
    expect(viaEmpty.error).toBeUndefined();
    expect(viaEmpty.stdout).toBe("OUT");
    const viaLeadingEmpty = await run(tmp, "mysh", cwd, ":/usr/bin");
    expect(viaLeadingEmpty.error).toBeUndefined();
    expect(viaLeadingEmpty.stdout).toBe("OUT");
  });

  it("refuses a relative shell that exists only in the parent's directory", async () => {
    const tmp = workspace();
    const cwd = deepWorkspace();
    const parentSide = workspace();
    writeFileSync(join(parentSide, "mysh"), '#!/bin/sh\nexec /bin/sh "$@"\n');
    chmodSync(join(parentSide, "mysh"), 0o755);
    const shell = relative(process.cwd(), join(parentSide, "mysh"));
    const result = await run(tmp, shell, cwd);
    expect(result.error).toContain("could not run command:");
    expect(result.error).toContain(shell);
    expect(result.error).toContain("ENOENT");
    expect(captures(tmp)).toEqual([]);
  });

  it("refuses a bare name found only in a parent-relative PATH directory", async () => {
    const tmp = workspace();
    const cwd = deepWorkspace();
    const parentSide = workspace();
    symlinkSync("/bin/sh", join(parentSide, "mysh"));
    const pathEntry = relative(process.cwd(), parentSide);
    const result = await run(tmp, "mysh", cwd, `${pathEntry}:/usr/bin:/bin`);
    expect(result.error).toContain("could not run command:");
    expect(result.error).toContain("not found in PATH");
    expect(captures(tmp)).toEqual([]);
  });

  // T/A/B, T/L -> A/B, T/sh -> /bin/sh. The kernel follows L before `..`, so
  // `L/..` is T/A, not T: normalising the text would approve the wrong file.
  function symlinkTree(): string {
    const root = workspace();
    mkdirSync(join(root, "A", "B"), { recursive: true });
    symlinkSync("A/B", join(root, "L"));
    symlinkSync("/bin/sh", join(root, "sh"));
    return root;
  }

  async function expectRefused(shell: string, cwd: string, tmp: string): Promise<void> {
    const result = await run(tmp, shell, cwd);
    expect(result.error).toContain("could not run command:");
    expect(result.error).toContain("ENOENT");
    expect(captures(tmp)).toEqual([]);
  }

  it("does not collapse `..` after a symlink in an absolute shell", async () => {
    const root = symlinkTree();
    await expectRefused(`${root}/L/../sh`, root, workspace());
  });

  it("does not collapse `..` after a symlink in a relative shell", async () => {
    const root = symlinkTree();
    await expectRefused("L/../sh", root, workspace());
  });

  it("resolves `..` from the child's physical directory when cwd is a symlink", async () => {
    const root = symlinkTree();
    await expectRefused("../sh", join(root, "L"), workspace());
  });

  it("does not collapse `..` after a symlink in a relative PATH entry", async () => {
    const root = symlinkTree();
    const result = await run(workspace(), "sh", root, "L/..");
    expect(result.error).toContain("not found in PATH");
  });

  it("keeps an absolute shell and an omitted cwd working", async () => {
    const tmp = workspace();
    const result = await run(tmp, "/bin/sh", undefined);
    expect(result.error).toBeUndefined();
    expect(result.stdout).toBe("OUT");
    const missing = await run(tmp, join(tmp, "nope"), undefined);
    expect(missing.error).toContain("ENOENT");
  });
});
