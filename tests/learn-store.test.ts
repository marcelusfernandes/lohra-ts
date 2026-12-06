import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";

import { appendLearnCandidate } from "../src/learn/inbox.js";
import { curateLearnings, listLearnings, retireLearning } from "../src/learn/index.js";
import { fixtureRoot, itWithAcl } from "./helpers/windows-auth-fixtures.js";

// Observe the first directory inspection, before mkdir or Windows ACL setup.
// A second SQLite connection must fail to take the writer lock at that instant.
const probe = vi.hoisted(() => ({ directory: "", inspect: null as (() => void) | null }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
      if (args[0] === probe.directory) probe.inspect?.();
      return actual.lstatSync(...args);
    },
  };
});

function note(
  home: string,
  sessionId: string,
  text: string,
  when = "2026-12-01T00:00:00.000Z",
): void {
  const result = appendLearnCandidate({
    home,
    sessionId,
    args: { type: "fact", text },
    now: () => when,
  });
  expect(result.ok).toBe(true);
}

describe("host curation (#1084)", () => {
  it("does not create a store without learnings, including used marks alone", () => {
    const home = fixtureRoot("learn-empty-");
    expect(listLearnings(home)).toEqual([]);
    curateLearnings(home, "no-inbox");
    expect(
      appendLearnCandidate({
        home,
        sessionId: "ref",
        args: { type: "used", id: "L-123456789abc", text: "Used the schema." },
      }).ok,
    ).toBe(true);
    curateLearnings(home, "ref");
    expect(listLearnings(home)).toEqual([]);
    expect(existsSync(join(home, "learnings"))).toBe(false);
    expect(retireLearning(home, "L-123456789abc")).toBe(false);
    expect(() => retireLearning(home, "../outside")).toThrow(/id/i);
  });

  itWithAcl(
    "folds repetitions, keeps first origin, isolates profiles and returns immutable copies",
    () => {
      const home = fixtureRoot("learn-dedup-");
      const other = fixtureRoot("learn-profile-");
      const text = "Use the CSV header.\nDo not guess the currency.";
      note(home, "one", text);
      note(home, "one", text);
      note(home, "two", text);
      curateLearnings(home, "one");
      curateLearnings(home, "two");
      curateLearnings(home, "one");
      const notes = listLearnings(home);
      expect(notes).toEqual([
        {
          id: notes[0]?.id,
          type: "fact",
          text,
          sessionId: "one",
          notedAt: "2026-12-01T00:00:00.000Z",
        },
      ]);
      expect(notes[0]?.id).toMatch(/^L-[a-f0-9]{12}$/u);
      expect(Object.isFrozen(notes)).toBe(true);
      expect(Object.isFrozen(notes[0])).toBe(true);
      expect(listLearnings(other)).toEqual([]);
      const id = notes[0]?.id ?? "";
      const directory = join(home, "learnings");
      expect(readdirSync(directory).filter((f) => f.endsWith(".md"))).toEqual([id + ".md"]);
      const path = join(directory, id + ".md");
      expect(readFileSync(path, "utf8")).toContain(text);
      if (process.platform !== "win32") {
        expect(statSync(path).mode & 0o777).toBe(0o600);
        expect(statSync(directory).mode & 0o777).toBe(0o700);
      }
      note(other, "own", text);
      curateLearnings(other, "own");
      expect(listLearnings(other)[0]).toMatchObject({ id, sessionId: "own" });
      expect(retireLearning(home, id)).toBe(true);
      expect(retireLearning(home, id)).toBe(false);
      curateLearnings(home, "two");
      expect(listLearnings(home)).toEqual([]);
      expect(listLearnings(other)).toHaveLength(1);
      expect(readFileSync(path, "utf8")).not.toContain(text);
    },
  );

  it("fences creation, listing and retirement before the first directory check", () => {
    const home = fixtureRoot("learn-bootstrap-");
    note(home, "one", "Check before writing.");
    probe.directory = join(home, "learnings");
    const contender = new Database(join(home, ".learnings.guard.sqlite"), { timeout: 0 });
    try {
      probe.inspect = () => {
        contender.exec("BEGIN IMMEDIATE");
        contender.exec("ROLLBACK");
        throw new Error("directory inspected outside the guard");
      };
      for (const action of [
        () => {
          curateLearnings(home, "one");
        },
        () => listLearnings(home),
        () => retireLearning(home, "L-123456789abc"),
      ])
        expect(action).toThrow(/database is locked/);
      expect(existsSync(probe.directory)).toBe(false);
    } finally {
      probe.inspect = null;
      probe.directory = "";
      contender.close();
    }
  });

  itWithAcl(
    "serializes independent hosts, keeps distinct notes, and fences retirement against replay",
    async () => {
      const home = fixtureRoot("learn-fence-");
      note(home, "a", "Use integer cents.");
      note(home, "b", "Use paid rows only.", "2026-12-02T01:00:00.000Z");
      const child = (session: string, id = "") =>
        promisify(execFile)(
          process.execPath,
          [
            "--import",
            "tsx",
            "--input-type=module",
            "-e",
            'import {curateLearnings,retireLearning} from "./src/learn/index.ts"; const [,home,session,id] = process.argv; if(id) retireLearning(home,id); else curateLearnings(home,session);',
            home,
            session,
            id,
          ],
          { timeout: 30_000 },
        );
      await Promise.all([child("a"), child("b")]);
      const ordered = listLearnings(home);
      expect(ordered.map((n) => n.sessionId)).toEqual(["b", "a"]);
      const retired = ordered[1]?.id ?? "";
      await Promise.all([child("a"), child("a", retired)]);
      curateLearnings(home, "a");
      expect(listLearnings(home)).toEqual([ordered[0]]);
    },
  );

  it("bounds and validates the complete inbox before publishing anything", () => {
    const home = fixtureRoot("learn-invalid-");
    note(home, "safe", "Keep this.");
    note(home, "safe", "Replace this.");
    const file = join(home, "learn_candidates", "safe.json");
    const valid = readFileSync(file, "utf8");
    for (const value of ["sk-" + "x".repeat(35), "x".repeat(1001), "hidden\u200Btext", ""]) {
      writeFileSync(file, valid.replace("Replace this.", value));
      expect(() => {
        curateLearnings(home, "safe");
      }).toThrow(/invalid|candidate/i);
      expect(listLearnings(home)).toEqual([]);
    }
    writeFileSync(file, " ".repeat(256 * 1024) + valid);
    expect(() => {
      curateLearnings(home, "safe");
    }).toThrow(/limit|large/i);
    expect(() => {
      curateLearnings(home, "../outside");
    }).toThrow(/session/i);
  });

  it("refuses oversized notes, corrupt data and redirected directories", () => {
    const home = fixtureRoot("learn-corrupt-");
    const dir = join(home, "learnings");
    mkdirSync(dir, { mode: 0o700 });
    const file = join(dir, "L-abcdef012345.md");
    writeFileSync(file, "malformed", { mode: 0o600 });
    expect(() => listLearnings(home)).toThrow(/invalid|corrupt/i);
    writeFileSync(file, "x".repeat(65_536));
    expect(() => listLearnings(home)).toThrow(/limit|large/i);
    const redirected = fixtureRoot("learn-link-");
    symlinkSync(dir, join(redirected, "learnings"), "junction");
    note(redirected, "one", "Keep this.");
    expect(() => {
      curateLearnings(redirected, "one");
    }).toThrow(/directory|link/i);
    expect(() => listLearnings(redirected)).toThrow(/directory|link/i);
  });
});
