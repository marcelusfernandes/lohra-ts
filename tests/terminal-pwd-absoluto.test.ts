import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { spawn } from "node-pty";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { terminalTool } from "../src/tools/terminal.js";

vi.mock("node-pty", { spy: true });

describe.skipIf(process.platform === "win32")("terminal: PWD absoluto (#1153)", () => {
  const root = process.cwd();
  const tests = join(root, "tests");

  beforeEach(() => {
    vi.stubEnv("SHELL", "/bin/sh");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it("mantém o TMPDIR derivado de PWD após cd com cwd ponto", async () => {
    const command = `printf '%s\\n' "$PWD"
pwd
pwd -P
export TMPDIR="$PWD/scratch/tmp"
cd tests || exit 1
printf '%s' "$TMPDIR"`;
    const result: unknown = JSON.parse(await terminalTool({ command, cwd: "." }));
    expect(result).toMatchObject({
      exit_code: 0,
      stdout: [root, root, root, `${root}/scratch/tmp`].join("\n"),
    });
  });

  it.each([
    { args: {}, expected: root },
    { args: { cwd: "." }, expected: root },
    { args: { cwd: "tests" }, expected: tests },
    { args: { cwd: tests }, expected: tests },
  ])(
    "entrega o diretório de $args ao PTY mesmo se o shell corrigir PWD",
    async ({ args, expected }) => {
      const result: unknown = JSON.parse(await terminalTool({ command: "pwd -P", ...args }));
      expect(vi.mocked(spawn).mock.calls[0]?.[2]?.cwd).toBe(expected);
      expect(result).toMatchObject({ exit_code: 0, stdout: `${expected}\n`, stderr: "" });
    },
  );

  it("segue o link antes de subir com .. no cwd relativo", async () => {
    const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "lohra-pwd-")));
    try {
      mkdirSync(join(sandbox, "a", "b"), { recursive: true });
      symlinkSync("a/b", join(sandbox, "link"));
      const cwd = `${relative(process.cwd(), sandbox)}/link/..`;
      const result: unknown = JSON.parse(await terminalTool({ cwd, command: "pwd -P; exit 7" }));
      expect(result).toMatchObject({ stdout: `${sandbox}/a\n`, exit_code: 7 });
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
