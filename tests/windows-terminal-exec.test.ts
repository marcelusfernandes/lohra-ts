import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ApprovalManager } from "../src/tools/approval.js";
import { terminalShellInvocation, terminalTool } from "../src/tools/terminal.js";

let workspace: string | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true });
  workspace = undefined;
});

describe("Windows terminal execution", () => {
  it("routes an approved Windows command through the bridge after the dangerous-command check", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    const bridged = '{"ok":true,"stdout":"OUT\\r\\n","stderr":"","exit_code":0}';
    const bridge = vi.fn(() => Promise.resolve(bridged));
    vi.doMock("../src/tools/terminal-windows.js", () => ({ runWindowsTerminalBridge: bridge }));
    vi.doMock("node-pty", () => ({
      spawn: () => {
        throw new Error("direct PTY invoked");
      },
    }));
    vi.resetModules();
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
    try {
      const { terminalTool: isolatedTool } = await import("../src/tools/terminal.js");
      const approved = await isolatedTool(
        { command: "echo OUT" },
        { approvalManager: new ApprovalManager() },
      );
      expect(approved).toBe(bridged);
      expect(bridge).toHaveBeenCalledOnce();
      const refused = JSON.parse(
        await isolatedTool(
          { command: "sudo echo OUT" },
          { approvalManager: new ApprovalManager() },
        ),
      ) as { error: string; refusal: string };
      expect(refused.error).toContain("dangerous-command policy");
      expect(refused.refusal).toBe("final");
      expect(bridge).toHaveBeenCalledOnce();
    } finally {
      if (platform !== undefined) Object.defineProperty(process, "platform", platform);
      vi.doUnmock("node-pty");
      vi.doUnmock("../src/tools/terminal-windows.js");
      vi.resetModules();
    }
  });

  it("starts the Windows shell only after UTF-8 setup, keeping the command out of the launcher syntax", () => {
    const stdout = String.raw`C:\capture space ü\stdout`;
    const stderr = String.raw`C:\capture space ü\stderr`;
    const command = 'echo "A&B" & echo !ok! ^& %COMSPEC%';
    const invocation = terminalShellInvocation(command, stdout, stderr, "win32");
    expect(invocation.executable).toBe(process.execPath);
    expect(Array.isArray(invocation.args)).toBe(true);
    expect(invocation.args.slice(-4)).toEqual([
      expect.stringMatching(/terminal-windows-utf8\.[tj]s$/u),
      process.env.ComSpec ?? "cmd.exe",
      `/d /s /c (${command}) 1>"${stdout}" 2>"${stderr}"`,
      `${stdout}.fault`,
    ]);
  });

  it.skipIf(process.platform !== "win32")(
    "captures localized dir, native and UTF-8 output without changing the caller console",
    async () => {
      workspace = mkdtempSync(join(tmpdir(), "lohra terminal espaço ü "));
      const filename = "ação não concluída & café.txt";
      writeFileSync(join(workspace, filename), "");
      const page = () => {
        const cp = spawnSync(join(process.env.SystemRoot ?? "", "System32", "chcp.com"), []);
        if (cp.error) throw cp.error;
        // CI agents may have no attached console. Compare the full response, including
        // that case, instead of assuming a particular OEM page or display language.
        return { status: cp.status, stdout: cp.stdout, stderr: cp.stderr };
      };
      const before = page();
      const response = JSON.parse(
        await terminalTool({
          command:
            'dir /b *.txt & echo "ação & café" & echo não há saída 1>&2 & dir /b inexistente-1048.txt & exit /b 7',
          cwd: workspace,
        }),
      ) as { ok: boolean; stdout: string; stderr: string; exit_code: number };
      expect(response.ok).toBe(true);
      expect(response.exit_code).toBe(7);
      expect(response.stdout.trim().split(/\r?\n/u)).toEqual([filename, '"ação & café"']);
      expect(response.stderr).toContain("não há saída");
      expect(response.stderr).not.toContain("\uFFFD");
      expect(page()).toEqual(before);
    },
    12_000,
  );

  it.skipIf(process.platform !== "win32")(
    "keeps UTF-8 characters across capture blocks on both streams alongside cmd builtins",
    async () => {
      workspace = mkdtempSync(join(tmpdir(), "lohra utf8 & espaço "));
      const emitter = join(workspace, "emit & saída.cjs");
      const payload = "x".repeat(8191) + "😀áçã";
      writeFileSync(
        emitter,
        'const s="x".repeat(8191)+"😀áçã";process.stdout.write(s);process.stderr.write(s);',
      );
      const result = JSON.parse(
        await terminalTool({
          command: `"${process.execPath}" "${emitter}" & echo ação & echo revisão 1>&2`,
          cwd: workspace,
        }),
      ) as { stdout: string; stderr: string; exit_code: number };
      expect(result.exit_code).toBe(0);
      expect(result.stdout.trimEnd()).toBe(payload + "ação");
      expect(result.stderr.trimEnd()).toBe(payload + "revisão");
    },
    12_000,
  );

  it.skipIf(process.platform !== "win32")(
    "captures stdout, stderr and exit 7 in a Unicode cwd with spaces",
    async () => {
      workspace = mkdtempSync(join(tmpdir(), "lohra terminal espaço ü "));
      writeFileSync(join(workspace, "marker.txt"), "OUT");
      const response = await terminalTool(
        {
          command: "type marker.txt & echo ERR 1>&2 & exit /b 7",
          cwd: workspace,
        },
        { approvalManager: new ApprovalManager() },
      );
      const result = JSON.parse(response) as {
        ok: boolean;
        stdout: string;
        stderr: string;
        exit_code: number;
      };
      expect(result.ok).toBe(true);
      expect(result.stdout).toBe("OUT");
      expect(result.stderr.trim()).toBe("ERR");
      expect(result.exit_code).toBe(7);
      expect(readFileSync(join(workspace, "marker.txt"), "utf8")).toBe("OUT");
    },
  );

  it("reports a spawn failure with a concrete cause on each platform", async () => {
    workspace = mkdtempSync(join(tmpdir(), "lohra terminal spawn ü "));
    const missing = join(workspace, "missing-shell.exe");
    vi.stubEnv(process.platform === "win32" ? "ComSpec" : "SHELL", missing);
    const response = await terminalTool(
      { command: process.platform === "win32" ? "echo OUT" : "printf OUT", cwd: workspace },
      { approvalManager: new ApprovalManager() },
    );
    const result = JSON.parse(response) as {
      error?: string;
      stderr?: string;
      exit_code?: number;
    };
    if (process.platform === "win32") {
      expect(result.error).toContain("could not run command:");
      expect(result.error).toContain(missing);
    } else {
      // On POSIX, node-pty reports an execvp failure on the PTY stream after
      // spawn rather than throwing synchronously.
      expect(result.exit_code).toBe(1);
      expect(result.stderr).toContain("execvp(3) failed");
      expect(result.stderr).toContain("No such file or directory");
    }
  });

  it("reports a shell syntax/command failure instead of an empty success", async () => {
    const command = "lohra_missing_command_743";
    const response = await terminalTool({ command }, { approvalManager: new ApprovalManager() });
    const result = JSON.parse(response) as { ok: boolean; stderr: string; exit_code: number };
    expect(result.ok).toBe(true);
    expect(result.exit_code).not.toBe(0);
    expect(result.stderr).toContain(command);
  });

  it("keeps the dangerous-command refusal before spawning a shell", async () => {
    const response = await terminalTool(
      { command: "sudo echo OUT" },
      { approvalManager: new ApprovalManager() },
    );
    const result = JSON.parse(response) as { error: string; refusal: string };
    expect(result.error).toContain("dangerous-command policy");
    expect(result.refusal).toBe("final");
  });
});
