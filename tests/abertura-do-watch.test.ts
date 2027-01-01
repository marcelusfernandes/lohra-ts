import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lohra-abertura-watch-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function entry(args: readonly string[], trace = false) {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      ...(trace ? ["--import", "./tests/fixtures/abertura-do-watch/trace-registration.mjs"] : []),
      "src/cli.ts",
      ...args,
    ],
    {
      encoding: "utf8",
      timeout: 10_000,
      env: { PATH: process.env.PATH, HOME: home, LOHRA_HOME: join(home, "lohra") },
    },
  );
  if (result.error) throw result.error;
  return result;
}

it("carrega a rota do Watch sem carregar chat, dashboard ou serve", () => {
  const result = entry(["watch", "--help"], true);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("usage: lohra watch");
  expect(result.stderr).toContain("lohra-load: cli\n");
  expect(result.stderr).toContain("lohra-load: commands/watch\n");
  const otherCommands = result.stderr
    .split("\n")
    .filter((line) => /^lohra-load: commands\/(?:chat|dashboard|serve)$/u.test(line));
  expect(otherCommands).toEqual([]);
  expect(existsSync(join(home, "lohra"))).toBe(false);
}, 15_000);
