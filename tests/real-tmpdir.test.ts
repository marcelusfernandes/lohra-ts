import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { realTmpdir } from "./helpers/real-tmpdir.js";

const originalTmpdir = process.env["TMPDIR"];
const cleanups: string[] = [];

afterEach(() => {
  if (originalTmpdir === undefined) delete process.env["TMPDIR"];
  else process.env["TMPDIR"] = originalTmpdir;
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("realTmpdir com TMPDIR simbólico (POSIX)", () => {
  it.each(["darwin", "linux"] as const)("resolve o link em %s", (platform) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lohra-real-tmpdir-")));
    cleanups.push(base);
    const target = join(base, "target");
    const link = join(base, "link");
    mkdirSync(target);
    symlinkSync(target, link, "dir");
    process.env["TMPDIR"] = link;

    expect(tmpdir()).toBe(link);
    expect(realTmpdir(platform)).toBe(target);
  });

  it("não resolve o link em win32, mesmo com TMPDIR simbólico", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lohra-real-tmpdir-")));
    cleanups.push(base);
    const target = join(base, "target");
    const link = join(base, "link");
    mkdirSync(target);
    symlinkSync(target, link, "dir");
    process.env["TMPDIR"] = link;

    expect(realTmpdir("win32")).toBe(link);
  });
});

describe("realTmpdir em win32", () => {
  it("devolve tmpdir() sem transformação", () => {
    expect(realTmpdir("win32")).toBe(tmpdir());
  });
});
