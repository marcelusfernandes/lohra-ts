import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, sep } from "node:path";

import type { ToolArguments } from "../tools/types.js";

export const maxBytes = 1024 * 1024;
const maxPath = 4096;

export interface FileReceipt {
  readonly target: string;
  // Remains after expiry of the private request. Never downgrade a pending
  // reread to a legacy receipt if the caller omits --verify.
  readonly reread?: true;
  // Host-only binding for a single write under a versioned assignment.
  readonly compound?: string;
  readonly blocked?: true;
  readonly digest: string;
  readonly identity: string;
}

export function digest(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function targetOf(cwd: string, args: ToolArguments): string | null {
  const path = args.path;
  if (typeof path !== "string" || !path || path.split(/[\\/]/u).includes("..")) return null;
  // Match writeFileTool, including symlink traversal. Never normalize link/..
  // into another path in order to accept it.
  const target = isAbsolute(path) ? path : cwd + sep + path;
  return isAbsolute(target) && target.length <= maxPath ? target : null;
}

// Inspect a bounded regular file without trusting read_file's tool response.
// Pin both the directory entry and the opened object before and after reading.
function inspectFile(target: string): { bytes: Buffer; receipt: FileReceipt } | null {
  const path = realpathSync.native(target);
  const before = lstatSync(target, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(maxBytes)) return null;
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const bytes = Buffer.alloc(Number(before.size) + 1);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== Number(before.size)) return null;
    const content = bytes.subarray(0, -1);
    const after = [fstatSync(fd, { bigint: true }), lstatSync(target, { bigint: true })];
    if (
      realpathSync.native(target) !== path ||
      after.some(
        (row) =>
          !row.isFile() ||
          row.nlink !== 1n ||
          row.dev !== before.dev ||
          row.ino !== before.ino ||
          row.ctimeNs !== before.ctimeNs ||
          row.mtimeNs !== before.mtimeNs ||
          row.size !== before.size,
      )
    )
      return null;
    const identity = digest(
      [path, before.dev, before.ino, before.ctimeNs, before.mtimeNs].join("\0"),
    );
    return { bytes: content, receipt: { target, digest: digest(content), identity } };
  } finally {
    closeSync(fd);
  }
}

export function readBoundedFile(target: string): { bytes: Buffer; receipt: FileReceipt } {
  const file = inspectFile(target);
  if (!file) throw new Error("CHAT_EFFECT_UNCERTAIN");
  return file;
}

function inspect(target: string, expected: string): string | null {
  const file = inspectFile(target);
  return file?.receipt.digest === expected ? file.receipt.identity : null;
}

export function captureFile(cwd: string, args: ToolArguments, result: string): FileReceipt | null {
  const target = targetOf(cwd, args);
  if (!target || typeof args.content !== "string" || Buffer.byteLength(args.content) > maxBytes)
    return null;
  const response = JSON.parse(result) as Record<string, unknown>;
  if (
    response.ok !== true ||
    response.path !== args.path ||
    response.bytes_written !== Buffer.byteLength(args.content)
  )
    return null;
  const expected = digest(args.content);
  const identity = inspect(target, expected);
  return identity ? { target, digest: expected, identity } : null;
}

function validMarker(file: FileReceipt, raw: string) {
  if (!Object.hasOwn(file, "compound")) return !Object.hasOwn(file, "blocked");
  return (
    typeof file.compound === "string" &&
    /^[a-f0-9]{64}$/u.test(file.compound) &&
    (!Object.hasOwn(file, "blocked") || file.blocked === true) &&
    Object.keys(file).every((key) =>
      ["target", "digest", "identity", "reread", "compound", "blocked"].includes(key),
    ) &&
    JSON.stringify(file) === raw
  );
}

export function verifiedFile(raw: string | null): FileReceipt {
  if (raw !== null) {
    try {
      const file = JSON.parse(raw) as FileReceipt;
      if (
        (!Object.hasOwn(file, "reread") || file.reread === true) &&
        validMarker(file, raw) &&
        typeof file.target === "string" &&
        isAbsolute(file.target) &&
        file.target.length <= maxPath &&
        typeof file.digest === "string" &&
        typeof file.identity === "string" &&
        inspect(file.target, file.digest) === file.identity
      )
        return file;
    } catch (error) {
      throw new Error("CHAT_EFFECT_UNCERTAIN", { cause: error });
    }
  }
  throw new Error("CHAT_EFFECT_UNCERTAIN");
}

export function sameTarget(file: FileReceipt, cwd: string, args: ToolArguments): boolean {
  return file.target === targetOf(cwd, args);
}

export function repeats(file: FileReceipt, cwd: string, args: ToolArguments): boolean {
  return (
    sameTarget(file, cwd, args) &&
    typeof args.content === "string" &&
    digest(args.content) === file.digest
  );
}
