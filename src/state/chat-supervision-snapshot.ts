import { spawnSync } from "node:child_process";
import { lstatSync, statSync, type BigIntStats } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

import { walHeader } from "../watch/read-wal.js";

const maxBytes = 128 * 1024 * 1024;
const attempts = 2;
const walHeaderBytes = 32;
const frameHeaderBytes = 24;
const sqliteHeader = Buffer.from("SQLite format 3\0");

export class ChatSupervisionSnapshotUnavailable extends Error {
  constructor() {
    super("CHAT_SUPERVISION_SNAPSHOT");
  }
}

function invalid(): never {
  throw new Error("CHAT_SUPERVISION_STATE");
}

function file(path: string) {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1n)) invalid();
  return info;
}

function observe(path: string) {
  const directory = statSync(dirname(path), { bigint: true });
  const main = file(path);
  const wal = file(path + "-wal");
  const journal = lstatSync(path + "-journal", { throwIfNoEntry: false });
  const orphanIndex = !wal && lstatSync(path + "-shm", { throwIfNoEntry: false });
  if (!main || journal || orphanIndex) throw new ChatSupervisionSnapshotUnavailable();
  return { directory, main, wal };
}

function signature(info: BigIntStats | undefined) {
  return info
    ? [info.dev, info.ino, info.birthtimeNs, info.size, info.ctimeNs, info.mtimeNs].join(":")
    : null;
}

type Observation = ReturnType<typeof observe>;

function sameSnapshot(before: Observation, after: Observation) {
  return (
    signature(before.directory) === signature(after.directory) &&
    signature(before.main) === signature(after.main) &&
    signature(before.wal) === signature(after.wal)
  );
}

// Closing a descriptor in the same process may release a SQLite connection's
// POSIX locks. Read into a private pipe from another process. Do not create
// files in TMPDIR or any other path before the stored task root is known.
const COPY = `
  const fs = require("node:fs");
  const files = JSON.parse(fs.readFileSync(0, "utf8"));
  const buffer = Buffer.alloc(1024 * 1024);
  const signature = (info) =>
    [info.dev, info.ino, info.birthtimeNs, info.size, info.ctimeNs, info.mtimeNs].join(":");
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  for (const [path, expected, size] of files) {
    let input;
    try {
      input = fs.openSync(path, flags);
      const before = fs.fstatSync(input, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n || signature(before) !== expected) {
        process.exitCode = 2;
        break;
      }
      let remaining = size;
      while (remaining > 0) {
        const bytes = fs.readSync(input, buffer, 0, Math.min(buffer.length, remaining), null);
        if (bytes === 0) break;
        fs.writeFileSync(1, buffer.subarray(0, bytes));
        remaining -= bytes;
      }
      if (remaining !== 0 || signature(fs.fstatSync(input, { bigint: true })) !== expected) {
        process.exitCode = 2;
        break;
      }
    } catch (error) {
      process.exitCode = ["ENOENT", "ESTALE"].includes(error.code) ? 2 : 3;
      break;
    } finally {
      if (input !== undefined) fs.closeSync(input);
    }
  }
`;

function copy(path: string, { main, wal }: Observation): Buffer | undefined {
  const total = main.size + (wal?.size ?? 0n);
  if (total > BigInt(maxBytes)) throw new ChatSupervisionSnapshotUnavailable();
  const files = [[path, signature(main), Number(main.size)]];
  if (wal) files.push([path + "-wal", signature(wal), Number(wal.size)]);
  const result = spawnSync(process.execPath, ["--input-type=commonjs", "--eval", COPY], {
    env: {},
    cwd: "/",
    timeout: 2_000,
    maxBuffer: maxBytes + 1024,
    killSignal: "SIGKILL",
    input: JSON.stringify(files),
  });
  if (
    result.status === 2 ||
    (result.error && "code" in result.error && result.error.code === "ETIMEDOUT")
  )
    return undefined;
  if (result.status !== 0 || result.stdout.length !== Number(total)) invalid();
  return result.stdout;
}

function databaseHeader(bytes: Buffer) {
  if (bytes.length < 100 || !bytes.subarray(0, sqliteHeader.length).equals(sqliteHeader)) invalid();
  const encoded = bytes.readUInt16BE(16);
  const pageSize = encoded === 1 ? 65_536 : encoded;
  const version = bytes[18];
  if (
    pageSize < 512 ||
    (pageSize & (pageSize - 1)) !== 0 ||
    bytes.length % pageSize !== 0 ||
    (version !== 1 && version !== 2) ||
    version !== bytes[19]
  )
    invalid();
  const physical = bytes.length / pageSize;
  const pages = bytes.readUInt32BE(24) === bytes.readUInt32BE(92) ? bytes.readUInt32BE(28) : 0;
  return { pageSize, physical, pages, version };
}

interface WalCommit {
  readonly end: number;
  readonly pages: number;
}

// SQLite uses the last valid commit before the first incomplete or invalid
// frame. Uncommitted frames and stale frames from another WAL generation
// must not affect the materialized view.
function lastWalCommit(wal: Buffer, pageSize: number): WalCommit | undefined {
  if (wal.length < walHeaderBytes) invalid();
  const generation = wal.subarray(0, walHeaderBytes);
  const sum = walHeader(generation, pageSize);
  if (!sum) invalid();
  const salt = generation.readBigUInt64BE(16);
  const stride = frameHeaderBytes + pageSize;
  const deadline = performance.now() + 500;
  let commit: WalCommit | undefined;
  for (let at = walHeaderBytes; at + stride <= wal.length; at += stride) {
    if (performance.now() >= deadline) throw new ChatSupervisionSnapshotUnavailable();
    if (wal.readUInt32BE(at) === 0 || wal.readBigUInt64BE(at + 8) !== salt) break;
    sum.add(wal, at, at + 8);
    sum.add(wal, at + frameHeaderBytes, at + stride);
    if (!sum.matches(wal, at + 16)) break;
    const pages = wal.readUInt32BE(at + 4);
    if (pages > 0) commit = { end: at + stride, pages };
  }
  return commit;
}

function applyCommit(
  main: Buffer,
  wal: Buffer,
  { end, pages }: WalCommit,
  { pageSize, physical }: ReturnType<typeof databaseHeader>,
): Buffer {
  const size = pages * pageSize;
  if (size > maxBytes) throw new ChatSupervisionSnapshotUnavailable();
  const image = size > main.length ? Buffer.alloc(size) : main.subarray(0, size);
  if (size > main.length) main.copy(image);

  // A partial checkpoint can leave the main file shorter than its logical
  // size. Every page beyond the physical file must come from committed WAL.
  const covered = new Uint8Array(Math.max(0, pages - physical));
  let missing = covered.length;
  const stride = frameHeaderBytes + pageSize;
  for (let at = walHeaderBytes; at < end; at += stride) {
    const page = wal.readUInt32BE(at);
    if (page > pages) continue;
    wal.copy(image, (page - 1) * pageSize, at + frameHeaderBytes, at + stride);
    const index = page - physical - 1;
    if (index >= 0 && covered[index] === 0) {
      covered[index] = 1;
      missing--;
    }
  }
  if (missing || databaseHeader(image).pageSize !== pageSize) invalid();
  // The last commit's database size is authoritative for the image, even
  // when page 1 was last written before that commit.
  image.writeUInt32BE(pages, 28);
  image.writeUInt32BE(image.readUInt32BE(24), 92);
  return image;
}

function serializedDatabase(main: Buffer, wal: Buffer) {
  const header = databaseHeader(main);
  if (wal.length > 0 && header.version !== 2) invalid();
  const commit = wal.length > 0 ? lastWalCommit(wal, header.pageSize) : undefined;
  if (!commit && header.physical < header.pages) invalid();
  const image = commit ? applyCommit(main, wal, commit, header) : main;
  // SQLite deserialization has no WAL or filesystem for this view. Disable
  // WAL on the consolidated private image, leaving both originals untouched.
  image[18] = 1;
  image[19] = 1;
  return image;
}

export function withChatSupervisionSnapshot<T>(
  path: string,
  run: (database: Database.Database, original: Observation) => T,
): T {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const before = observe(path);
    const bytes = copy(path, before);
    if (!bytes || !sameSnapshot(before, observe(path))) continue;
    const edge = Number(before.main.size);
    const image = serializedDatabase(bytes.subarray(0, edge), bytes.subarray(edge));
    const database = new Database(image, { readonly: true });
    try {
      database.defaultSafeIntegers(true);
      database.exec("PRAGMA temp_store=MEMORY; PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
      return database
        .transaction(() => {
          if (database.pragma("quick_check(1)", { simple: true }) !== "ok") invalid();
          return run(database, before);
        })
        .deferred();
    } finally {
      database.close();
    }
  }
  throw new ChatSupervisionSnapshotUnavailable();
}
