import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, opendirSync } from "node:fs";
import { join } from "node:path";

import Database from "better-sqlite3";

import { atomicWritePrivate0600 } from "../auth/json-file.js";
import { ensureWindowsPrivateDirectory } from "../security/windows-file-protection.js";
import { readLearnFile } from "./bounded.js";
import { readLearnCandidates, validSessionId } from "./inbox.js";
import { hiddenCharacter } from "./invisible.js";
import { secretShape } from "./secrets.js";
import { isLearnType, LEARN_CAPS, LEARNING_ID, type LearnType } from "./types.js";

export interface Learning {
  readonly id: string;
  readonly type: Exclude<LearnType, "used">;
  readonly text: string;
  readonly sessionId: string;
  readonly notedAt: string;
}

// Each name is an immutable content identity. A retired learning keeps
// only its fingerprint so a resumed session cannot replay it into existence.
const MAX_ENTRIES = 4096;
const MAX_FILE_BYTES = LEARN_CAPS.textBytes + 256;
const RETIRED = /^<!-- retired ([0-9a-f]{64}) -->\n$/u;
const NOTE = /^<!-- lohra-learning-v1 (\w+) (\S+) (\S+) -->\n\n([\s\S]+)\n$/u;

function fingerprint(type: LearnType, text: string): string {
  return createHash("sha256").update(type).update("\0").update(text).digest("hex");
}

function learningId(hash: string): string {
  return "L-" + hash.slice(0, 12);
}

function validateText(text: string): boolean {
  return (
    text !== "" &&
    text.trim() === text &&
    Buffer.byteLength(text) <= LEARN_CAPS.textBytes &&
    hiddenCharacter(text) === null &&
    secretShape(text) === null
  );
}

function validateDate(value: string): boolean {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function decode(id: string, raw: string): Learning | string {
  const retired = RETIRED.exec(raw)?.[1];
  if (retired !== undefined && learningId(retired) === id) return retired;
  const [, type, sessionId, notedAt, text] = NOTE.exec(raw) ?? [];
  if (
    !isLearnType(type) ||
    type === "used" ||
    !sessionId ||
    !validSessionId(sessionId) ||
    !notedAt ||
    !validateDate(notedAt) ||
    !text ||
    !validateText(text) ||
    learningId(fingerprint(type, text)) !== id
  ) {
    throw new Error("Invalid learning " + id);
  }
  return Object.freeze({ id, type, sessionId, notedAt, text });
}

function encode(note: Learning): string {
  return `<!-- lohra-learning-v1 ${note.type} ${note.sessionId} ${note.notedAt} -->\n\n${note.text}\n`;
}

function checkDirectory(directory: string): boolean {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory()) throw new Error("Invalid learnings directory or link");
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
    throw new Error("Learnings directory must be private (0700)");
  return true;
}

// The guard must live outside learnings. A second host can observe that
// directory between mkdir and the Windows owner/ACL setup. Fence even the
// first inspection, including readers (publication also reserves empty files).
// SQLite releases the OS lock on process death, without a stealable TTL.
function guarded<T>(home: string, body: () => T): T {
  const fence = join(home, ".learnings.guard.sqlite");
  const prior = lstatSync(fence, { throwIfNoEntry: false });
  if (prior && (!prior.isFile() || prior.nlink !== 1))
    throw new Error("Invalid learnings guard or link");
  const db = new Database(fence, { timeout: process.platform === "win32" ? 30_000 : 2_000 });
  try {
    return db.transaction(body).immediate();
  } finally {
    db.close();
  }
}

function readEntries(directory: string): Map<string, Learning | string> {
  const result = new Map<string, Learning | string>();
  const dir = opendirSync(directory);
  try {
    for (let count = 0; ; count++) {
      const entry = dir.readSync();
      if (entry === null) return result;
      if (count >= MAX_ENTRIES) throw new Error("Learnings directory exceeds its entry limit");
      if (!entry.name.endsWith(".md")) continue;
      const id = entry.name.slice(0, -3);
      if (!LEARNING_ID.test(id)) throw new Error("Invalid learning filename");
      result.set(id, decode(id, readLearnFile(join(directory, entry.name), MAX_FILE_BYTES)));
    }
  } finally {
    dir.closeSync();
  }
}

export function curateLearnings(home: string, sessionId: string): void {
  const { candidates } = readLearnCandidates(home, sessionId);
  const notes: Learning[] = [];
  for (const { type, text, notedAt, learningId: ref } of candidates) {
    if (
      !validateText(text) ||
      !validateDate(notedAt) ||
      (type === "used" ? !ref || !LEARNING_ID.test(ref) : ref !== undefined)
    )
      throw new Error("Invalid learn candidate");
    if (type === "used") continue;
    const id = learningId(fingerprint(type, text));
    notes.push({ id, type, text, sessionId, notedAt });
  }
  if (notes.length === 0) return;
  const directory = join(home, "learnings");
  guarded(home, () => {
    if (!checkDirectory(directory)) {
      if (process.platform === "win32") ensureWindowsPrivateDirectory(directory);
      else mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (!checkDirectory(directory)) throw new Error("Missing learnings directory");
    }
    const known = readEntries(directory);
    const pending: Learning[] = [];
    for (const note of notes) {
      const existing = known.get(note.id);
      if (existing !== undefined) {
        const stored =
          typeof existing === "string" ? existing : fingerprint(existing.type, existing.text);
        if (stored !== fingerprint(note.type, note.text)) throw new Error("Learning id collision");
        continue;
      }
      known.set(note.id, note);
      pending.push(note);
    }
    if (known.size > MAX_ENTRIES - 2) throw new Error("Learnings store exceeds its entry limit");
    for (const note of pending)
      atomicWritePrivate0600(join(directory, note.id + ".md"), encode(note));
  });
}

export function listLearnings(home: string): readonly Learning[] {
  const directory = join(home, "learnings");
  if (!lstatSync(home, { throwIfNoEntry: false })) return Object.freeze([]);
  return guarded(home, () => {
    if (!checkDirectory(directory)) return Object.freeze([]);
    return Object.freeze(
      Array.from(readEntries(directory).values())
        .filter((item): item is Learning => typeof item !== "string")
        .sort((a, b) => b.notedAt.localeCompare(a.notedAt) || a.id.localeCompare(b.id)),
    );
  });
}

export function retireLearning(home: string, id: string): boolean {
  if (!LEARNING_ID.test(id)) throw new Error("Invalid learning id");
  const directory = join(home, "learnings");
  if (!lstatSync(home, { throwIfNoEntry: false })) return false;
  return guarded(home, () => {
    if (!checkDirectory(directory)) return false;
    const current = readEntries(directory).get(id);
    if (current === undefined || typeof current === "string") return false;
    atomicWritePrivate0600(
      join(directory, id + ".md"),
      `<!-- retired ${fingerprint(current.type, current.text)} -->\n`,
    );
    return true;
  });
}
