// Issue #1009: one JSON file per session, `<home>/learn_candidates/<id>.json`.
// Slice B (#1010) reads this inbox; it does not curate it. A refused note is
// never written. Writes are atomic and serialized per session file.
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { readLearnFile } from "./bounded.js";
import { hiddenCharacter } from "./invisible.js";
import { secretShape } from "./secrets.js";
import {
  isLearnType,
  LEARN_CAPS,
  LEARNING_ID,
  type LearnCandidate,
  type LearnInbox,
  type LearnReason,
  type LearnRefusal,
  type LearnType,
} from "./types.js";

const SESSION_ID = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CANDIDATE_ID = /^c-[0-9a-f]{12}$/;
const LOCK_WAIT_MS = 2_000;
const LOCK_STALE_MS = 5_000;

export type LearnAppendResult =
  | { readonly ok: true; readonly candidate: LearnCandidate; readonly noted: number }
  | { readonly ok: false; readonly refusal: LearnRefusal };

function refusal(reason: LearnReason, message: string): LearnAppendResult {
  return { ok: false, refusal: { reason, message } };
}

function sleepMs(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function inboxDirectory(home: string): string {
  return join(home, "learn_candidates");
}

export function validSessionId(sessionId: string): boolean {
  return SESSION_ID.test(sessionId);
}

function assertSessionId(sessionId: string): LearnRefusal | null {
  if (!validSessionId(sessionId)) {
    return {
      reason: "invalid",
      message: "Not noted: the session id cannot name an inbox file.",
    };
  }
  return null;
}

function inboxFile(home: string, sessionId: string): string {
  return join(inboxDirectory(home), `${sessionId}.json`);
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectStrings(entry, out);
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const entry of Object.values(value)) collectStrings(entry, out);
  }
}

function refuseStrings(args: Readonly<Record<string, unknown>>): LearnRefusal | null {
  const strings: string[] = [];
  collectStrings(args, strings);
  for (const text of strings) {
    const kind = secretShape(text);
    if (kind !== null) {
      return {
        reason: "secret_shape",
        message: `Not noted: it holds something shaped like a credential (${kind}).`,
      };
    }
    const hidden = hiddenCharacter(text);
    if (hidden !== null) {
      const hex = hidden.code.toString(16).toUpperCase().padStart(4, "0");
      return {
        reason: "invisible_unicode",
        message: `Not noted: it holds an invisible character (U+${hex}).`,
      };
    }
  }
  return null;
}

function noteBucket(type: LearnType): "notes" | "used" {
  switch (type) {
    case "lesson":
    case "fact":
    case "correction":
      return "notes";
    case "used":
      return "used";
    default: {
      const neverType: never = type;
      return neverType;
    }
  }
}

function parseCandidate(args: Readonly<Record<string, unknown>>):
  | LearnAppendResult
  | {
      readonly type: LearnType;
      readonly text: string;
      readonly learningId?: string;
    } {
  const content = refuseStrings(args);
  if (content !== null) return refusal(content.reason, content.message);
  if (!isLearnType(args.type)) {
    return refusal("invalid", "Not noted: type must be lesson, fact, correction, or used.");
  }
  if (typeof args.text !== "string" || args.text.trim().length === 0) {
    return refusal("invalid", "Not noted: 'text' must be a non-empty string.");
  }
  const text = args.text.trim();
  if (Buffer.byteLength(text, "utf8") > LEARN_CAPS.textBytes) {
    return refusal(
      "too_large",
      `Not noted: the text is over ${String(LEARN_CAPS.textBytes)} bytes.`,
    );
  }
  const rawId = typeof args.id === "string" ? args.id.trim() : "";
  if (args.type === "used") {
    if (!LEARNING_ID.test(rawId)) {
      return refusal(
        "invalid",
        "Not noted: a used mark needs the id of the learning that helped (L- and 12 hex digits).",
      );
    }
    return { type: args.type, text, learningId: rawId };
  }
  return { type: args.type, text };
}

function isCandidate(value: unknown): value is LearnCandidate {
  if (typeof value !== "object" || value === null) return false;
  const row = value as { readonly [key: string]: unknown };
  if (typeof row.id !== "string" || !CANDIDATE_ID.test(row.id)) return false;
  if (!isLearnType(row.type)) return false;
  if (typeof row.text !== "string" || typeof row.notedAt !== "string") return false;
  if (row.learningId !== undefined && typeof row.learningId !== "string") return false;
  return true;
}

function readStored(path: string, sessionId: string): LearnInbox {
  let raw: string;
  try {
    // At most 40 candidates of 1000 bytes each, including JSON escape overhead.
    raw = readLearnFile(path, 128 * 1024);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, sessionId, candidates: [] };
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`learn inbox for ${sessionId} is not JSON`, { cause: error });
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`learn inbox for ${sessionId} is not an object`);
  }
  const body = parsed as {
    readonly version?: unknown;
    readonly sessionId?: unknown;
    readonly candidates?: unknown;
  };
  if (body.version !== 1 || body.sessionId !== sessionId || !Array.isArray(body.candidates)) {
    throw new Error(`learn inbox for ${sessionId} is not a version 1 inbox`);
  }
  if (
    body.candidates.length > LEARN_CAPS.notesPerSession + LEARN_CAPS.usedPerSession ||
    !body.candidates.every(isCandidate)
  ) {
    throw new Error(`learn inbox for ${sessionId} holds a candidate that is not a note`);
  }
  const used = body.candidates.filter((candidate) => candidate.type === "used").length;
  if (
    used > LEARN_CAPS.usedPerSession ||
    body.candidates.length - used > LEARN_CAPS.notesPerSession
  ) {
    throw new Error("Learn inbox exceeds its candidate limit");
  }
  return {
    version: 1,
    sessionId,
    candidates: body.candidates.map((candidate) => Object.freeze({ ...candidate })),
  };
}

export function readLearnCandidates(home: string, sessionId: string): LearnInbox {
  const invalid = assertSessionId(sessionId);
  if (invalid !== null) throw new Error(invalid.message);
  const stored = readStored(inboxFile(home, sessionId), sessionId);
  return Object.freeze({
    version: 1,
    sessionId,
    candidates: Object.freeze(
      stored.candidates.map((candidate) => Object.freeze({ ...candidate })),
    ),
  });
}

function publish(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`;
  let descriptor: number | undefined;
  let cleanupError: unknown;
  try {
    descriptor = openSync(temporary, "wx", 0o600);
    writeFileSync(descriptor, body, { encoding: "utf8" });
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    try {
      renameSync(temporary, path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "EPERM") throw error;
      unlinkSync(path);
      renameSync(temporary, path);
    }
    chmodSync(path, 0o600);
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch (error) {
        cleanupError = error;
      }
    }
    try {
      unlinkSync(temporary);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") cleanupError = error;
    }
  }
  if (cleanupError !== undefined) {
    throw new Error("learn inbox temporary cleanup failed", { cause: cleanupError });
  }
}

function withSessionLock<T>(home: string, sessionId: string, body: () => T): T {
  const directory = inboxDirectory(home);
  mkdirSync(directory, { recursive: true });
  const lock = join(directory, `.${sessionId}.lock`);
  const started = Date.now();
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const age = Date.now() - statSync(lock).mtimeMs;
      if (age > LOCK_STALE_MS) {
        rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() - started > LOCK_WAIT_MS) {
        throw new Error(`learn inbox lock held for session ${sessionId}`, { cause: error });
      }
      sleepMs(20);
    }
  }
  try {
    return body();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

function mintId(existing: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const id = `c-${randomBytes(6).toString("hex")}`;
    if (!existing.has(id)) return id;
  }
  throw new Error("could not mint a learn candidate id");
}

export function appendLearnCandidate(input: {
  readonly home: string;
  readonly sessionId: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly now?: () => string;
}): LearnAppendResult {
  const invalid = assertSessionId(input.sessionId);
  if (invalid !== null) return refusal(invalid.reason, invalid.message);
  const parsed = parseCandidate(input.args);
  if ("ok" in parsed) return parsed;
  const draft = parsed;
  return withSessionLock(input.home, input.sessionId, () => {
    const stored = readStored(inboxFile(input.home, input.sessionId), input.sessionId);
    const bucket = noteBucket(draft.type);
    const cap = bucket === "used" ? LEARN_CAPS.usedPerSession : LEARN_CAPS.notesPerSession;
    const count = stored.candidates.filter(
      (candidate) => noteBucket(candidate.type) === bucket,
    ).length;
    if (count >= cap) {
      return refusal("too_many", `Not noted: this session already noted ${String(cap)} of these.`);
    }
    const candidate: LearnCandidate = Object.freeze({
      id: mintId(new Set(stored.candidates.map((item) => item.id))),
      type: draft.type,
      text: draft.text,
      notedAt: (input.now ?? (() => new Date().toISOString()))(),
      ...(draft.learningId === undefined ? {} : { learningId: draft.learningId }),
    });
    const candidates = Object.freeze([...stored.candidates, candidate]);
    const body = {
      version: 1 as const,
      sessionId: input.sessionId,
      candidates,
    };
    publish(inboxFile(input.home, input.sessionId), `${JSON.stringify(body, null, 2)}\n`);
    return { ok: true as const, candidate, noted: candidates.length };
  });
}
