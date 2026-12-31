import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";

import { spawn, type IPty } from "node-pty";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { executeTerminalPty, terminalTool } from "../src/tools/terminal.js";

vi.mock("node-pty", { spy: true });

function controlledPty() {
  const disposeData = vi.fn();
  const disposeExit = vi.fn();
  const kill = vi.fn();
  let emitExit: Parameters<IPty["onExit"]>[0] | undefined;
  const pty = {
    onData: () => ({ dispose: disposeData }),
    onExit: (listener) => {
      emitExit = listener;
      return { dispose: disposeExit };
    },
    kill,
  } satisfies Pick<IPty, "onData" | "onExit" | "kill">;
  vi.mocked(spawn, { partial: true }).mockReturnValueOnce(pty);
  const exit = (event: { exitCode: number; signal?: number | null }) => {
    if (!emitExit) throw new Error("missing PTY listener");
    // A native binding can supply null even though node-pty types only list undefined.
    emitExit(event as Parameters<typeof emitExit>[0]);
  };
  return { exit, disposeData, disposeExit, kill };
}

function expectInterruption(raw: string, signal: number, message: string | RegExp) {
  const result = JSON.parse(raw) as { error: string };
  expect(result.error).toMatch(message);
  expect(result).toEqual({ error: result.error, command: "echo ok", signal });
}

describe("terminal: término do PTY por sinal (#1190)", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "lohra-sinal-"));
    vi.stubEnv("SHELL", "/bin/sh");
    vi.stubEnv("TMPDIR", root);
    vi.stubEnv("TEMP", root);
    vi.stubEnv("TMP", root);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([{ exitCode: 0 }, { exitCode: 7, signal: 0 }, { exitCode: 0, signal: null }])(
    "preserva uma saída normal %j",
    async (event) => {
      const pty = controlledPty();
      const result = executeTerminalPty({ command: "echo ok" });
      pty.exit(event);
      expect(JSON.parse(await result)).toEqual({
        ok: true,
        stdout: "",
        stderr: "",
        exit_code: event.exitCode,
      });
    },
  );

  it.each([
    { exitCode: 0, signal: 15 },
    { exitCode: 7, signal: 9 },
  ])("descarta o código do PTY interrompido %j e limpa os recursos", async (event) => {
    const pty = controlledPty();
    const result = executeTerminalPty({ command: "echo ok" });
    pty.exit(event);
    expectInterruption(await result, event.signal, `signal ${String(event.signal)}`);
    expect(pty.disposeData).toHaveBeenCalledOnce();
    expect(pty.disposeExit).toHaveBeenCalledOnce();
    expect(readdirSync(root)).toEqual([]);
  });

  it("preserva a causa da falha de limpeza junto do sinal", async () => {
    const pty = controlledPty();
    pty.disposeData.mockImplementation(() => {
      throw new Error("cleanup fault");
    });
    const result = executeTerminalPty({ command: "echo ok" });
    pty.exit({ exitCode: 0, signal: 9 });
    expectInterruption(await result, 9, "data listener cleanup failed: cleanup fault");
    expect(pty.disposeExit).toHaveBeenCalledOnce();
    expect(readdirSync(root)).toEqual([]);
  });

  it("mantém o timeout como causa primária se a interrupção produz sinal", async () => {
    vi.useFakeTimers();
    const pty = controlledPty();
    const result = executeTerminalPty({ command: "echo ok", timeout: 1 });
    vi.advanceTimersByTime(1000);
    expect(pty.kill).toHaveBeenCalledOnce();
    pty.exit({ exitCode: 0, signal: 1 });
    expectInterruption(await result, 1, /^command timed out after 1s/u);
    expect(vi.getTimerCount()).toBe(0);
    expect(readdirSync(root)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "terminalTool identifica SIGTERM de um shell temporário que encerra a si mesmo",
    async () => {
      const shell = join(root, "shell");
      writeFileSync(shell, '#!/bin/sh\nkill -TERM "$$"\n', { mode: 0o700 });
      vi.stubEnv("SHELL", shell);
      const result = await terminalTool({ command: "echo ok", cwd: root, timeout: 3 });
      expectInterruption(result, constants.signals.SIGTERM, "signal");
      expect(readdirSync(root)).toEqual(["shell"]);
    },
  );
});
