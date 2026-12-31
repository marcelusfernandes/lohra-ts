import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { executeTerminalPty } from "../src/tools/terminal.js";

describe.skipIf(process.platform === "win32")("terminal POSIX: última linha do comando", () => {
  beforeEach(() => {
    vi.stubEnv("SHELL", "/bin/sh");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["", "\n"])("aceita o delimitador do heredoc seguido por %j", async (ending) => {
    const command = `cat <<'END'\nlohra-ok\nEND${ending}`;
    expect(JSON.parse(await executeTerminalPty({ command }))).toMatchObject({
      exit_code: 0,
      stdout: "lohra-ok\n",
      stderr: "",
    });
  });

  it("preserva pipe, canais e código de saída com comentário final", async () => {
    const command = "printf 'abc' | tr a-z A-Z; printf 'aviso' >&2; exit 7 # fim";
    expect(JSON.parse(await executeTerminalPty({ command }))).toMatchObject({
      exit_code: 7,
      stdout: "ABC",
      stderr: "aviso",
    });
  });
});
