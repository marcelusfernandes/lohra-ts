import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ApprovalManager } from "../src/tools/approval.js";
import { terminalTool } from "../src/tools/terminal.js";

// Issue #1128: no macOS o spawn-helper do node-pty sai com 1 sem mensagem
// quando o shell não existe; a ferramenta precisa dar a causa por conta própria.
const posix = process.platform !== "win32";

interface Result {
  readonly ok?: boolean;
  readonly error?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exit_code?: number;
}

describe("terminal: shell ausente ou não executável", () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function workspace(): string {
    const dir = mkdtempSync(join(tmpdir(), "lohra-shell-ausente-"));
    dirs.push(dir);
    return dir;
  }

  async function run(dir: string, shell: string, path?: string): Promise<Result> {
    if (posix) vi.stubEnv("TMPDIR", dir);
    else {
      vi.stubEnv("TEMP", dir);
      vi.stubEnv("TMP", dir);
    }
    vi.stubEnv(posix ? "SHELL" : "ComSpec", shell);
    if (path !== undefined) vi.stubEnv("PATH", path);
    const response = await terminalTool(
      { command: posix ? "printf OUT" : "echo OUT", cwd: dir },
      { approvalManager: new ApprovalManager() },
    );
    return JSON.parse(response) as Result;
  }

  function captures(dir: string): string[] {
    return readdirSync(dir).filter((name) => name.startsWith("lohra-terminal-"));
  }

  it("reports a missing absolute shell path with ENOENT", async () => {
    const dir = workspace();
    const missing = join(dir, "no-such-shell.exe");
    const result = await run(dir, missing);
    expect(result.error).toContain("could not run command:");
    expect(result.error).toContain(missing);
    expect(result.error).toContain("ENOENT");
    expect(captures(dir)).toEqual([]);
  });

  it.skipIf(!posix)("reports an existing shell without the execute bit with EACCES", async () => {
    const dir = workspace();
    const plain = join(dir, "plain-file");
    writeFileSync(plain, "#!/bin/sh\n");
    chmodSync(plain, 0o644);
    const result = await run(dir, plain);
    expect(result.error).toContain("could not run command:");
    expect(result.error).toContain(plain);
    expect(result.error).toContain("EACCES");
    expect(captures(dir)).toEqual([]);
  });

  it.skipIf(!posix)("reports a directory given as the shell", async () => {
    const dir = workspace();
    const result = await run(dir, dir);
    expect(result.error).toContain("could not run command:");
    expect(result.error).toContain(dir);
    expect(captures(dir)).toEqual([]);
  });

  it.skipIf(!posix)("reports a bare shell name that is not in PATH", async () => {
    const dir = workspace();
    const result = await run(dir, "lohra-no-such-shell-1128", dir);
    expect(result.error).toContain("could not run command:");
    expect(result.error).toContain("lohra-no-such-shell-1128");
    expect(result.error).toContain("not found in PATH");
    expect(captures(dir)).toEqual([]);
  });

  it.skipIf(!posix)(
    "does not accept a non-executable file in PATH for a bare shell name",
    async () => {
      const dir = workspace();
      writeFileSync(join(dir, "fake-sh"), "#!/bin/sh\n");
      chmodSync(join(dir, "fake-sh"), 0o644);
      const result = await run(dir, "fake-sh", dir);
      expect(result.error).toContain("could not run command:");
      expect(result.error).toContain("fake-sh");
    },
  );

  it.skipIf(!posix)("still runs with a valid absolute shell", async () => {
    const dir = workspace();
    const result = await run(dir, "/bin/sh");
    expect(result.error).toBeUndefined();
    expect(result.stdout).toBe("OUT");
    expect(result.exit_code).toBe(0);
    expect(captures(dir)).toEqual([]);
  });

  it.skipIf(!posix)("still runs with a bare shell name found in PATH", async () => {
    const dir = workspace();
    const result = await run(dir, "sh", "/bin:/usr/bin");
    expect(result.error).toBeUndefined();
    expect(result.stdout).toBe("OUT");
    expect(result.exit_code).toBe(0);
  });
});
