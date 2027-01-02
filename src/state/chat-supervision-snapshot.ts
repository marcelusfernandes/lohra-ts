import { spawnSync } from "node:child_process";
import {
  closeSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  type BigIntStats,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import Database from "better-sqlite3";

import { walCoverage, walHeader } from "../watch/read-wal.js";

const maxBytes = 128n * 1024n * 1024n;
const attempts = 2;

export class ChatSupervisionSnapshotUnavailable extends Error {
  constructor() {
    super("CHAT_SUPERVISION_SNAPSHOT");
  }
}

function file(path: string) {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1n)) throw new Error("CHAT_SUPERVISION_STATE");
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

// Read original files in a separate process. Closing a descriptor in a process
// that already has SQLite open could release that process's POSIX locks.
const COPY = `
  const fs = require("node:fs");
  const path = require("node:path");
  const [directory, files] = JSON.parse(fs.readFileSync(0, "utf8"));
  const buffer = Buffer.alloc(1024 * 1024);
  const signature = (info) =>
    [info.dev, info.ino, info.birthtimeNs, info.size, info.ctimeNs, info.mtimeNs].join(":");
  const inputFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  for (const [source, name, expected, size] of files) {
    let input, output;
    try {
      input = fs.openSync(source, inputFlags);
      const before = fs.fstatSync(input, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n || signature(before) !== expected) {
        process.exitCode = 2;
        break;
      }
      output = fs.openSync(path.join(directory, name), "wx", 0o600);
      let remaining = size;
      while (remaining > 0) {
        const bytes = fs.readSync(input, buffer, 0, Math.min(buffer.length, remaining), null);
        if (bytes === 0) break;
        fs.writeFileSync(output, buffer.subarray(0, bytes));
        remaining -= bytes;
      }
      if (remaining !== 0 || signature(fs.fstatSync(input, { bigint: true })) !== expected) {
        process.exitCode = 2;
        break;
      }
    } catch (error) {
      process.exitCode = ["ENOENT", "ENOSPC", "EDQUOT", "ESTALE"].includes(error.code) ? 2 : 3;
      break;
    } finally {
      if (output !== undefined) fs.closeSync(output);
      if (input !== undefined) fs.closeSync(input);
    }
  }
`;

function copy(path: string, temporary: string, { main, wal }: Observation) {
  const files = [[path, "state.db", signature(main), Number(main.size)]];
  if (wal) files.push([path + "-wal", "state.db-wal", signature(wal), Number(wal.size)]);
  const result = spawnSync(process.execPath, ["--input-type=commonjs", "--eval", COPY], {
    env: {},
    cwd: temporary,
    timeout: 2_000,
    maxBuffer: 1024,
    killSignal: "SIGKILL",
    input: JSON.stringify([temporary, files]),
  });
  if (
    result.status === 2 ||
    (result.error && "code" in result.error && result.error.code === "ETIMEDOUT")
  )
    return false;
  if (result.status !== 0) throw new Error("CHAT_SUPERVISION_STATE");
  return true;
}

function header(fd: number, size: number) {
  const buffer = Buffer.alloc(size);
  if (readSync(fd, buffer, 0, size, 0) !== size) throw new Error("CHAT_SUPERVISION_STATE");
  return buffer;
}

// Validate the snapshot's WAL header even when the main file is complete.
// SQLite may silently ignore an invalid WAL header when opening that copy.
function validateWal(path: string, observation: Observation) {
  const { main, wal } = observation;
  const fd = openSync(path, "r");
  try {
    const bytes = header(fd, 100);
    if (!bytes.subarray(0, 16).equals(Buffer.from("SQLite format 3\0")))
      throw new Error("CHAT_SUPERVISION_STATE");
    const encoded = bytes.readUInt16BE(16);
    const pageSize = encoded === 1 ? 65_536 : encoded;
    if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0 || main.size % BigInt(pageSize) !== 0n)
      throw new Error("CHAT_SUPERVISION_STATE");
    const physical = Number(main.size / BigInt(pageSize));
    const pages = bytes.readUInt32BE(24) === bytes.readUInt32BE(92) ? bytes.readUInt32BE(28) : 0;
    if (!wal || wal.size === 0n) {
      if (physical < pages) throw new Error("CHAT_SUPERVISION_STATE");
      return;
    }
    if (bytes[18] !== 2 || bytes[19] !== 2) throw new Error("CHAT_SUPERVISION_STATE");
    const fdWal = openSync(path + "-wal", "r");
    try {
      const generation = header(fdWal, 32);
      const sum = walHeader(generation, pageSize);
      if (!sum) throw new Error("CHAT_SUPERVISION_STATE");
      if (physical < pages) {
        const coverage = walCoverage(
          fdWal,
          wal.size,
          generation,
          { bytes, physical, pages, pageSize },
          sum,
        );
        if (coverage === "busy" || coverage === "unsupported")
          throw new ChatSupervisionSnapshotUnavailable();
        if (coverage !== "covered") throw new Error("CHAT_SUPERVISION_STATE");
      }
    } finally {
      closeSync(fdWal);
    }
  } finally {
    closeSync(fd);
  }
}

function scratchRoot(path: string) {
  try {
    const root = realpathSync.native(tmpdir());
    const outside = relative(dirname(path), root);
    if (outside === ".." || outside.startsWith(".." + sep) || isAbsolute(outside)) return root;
  } catch {
    // The command cannot take a snapshot without a separate temporary area.
  }
  throw new ChatSupervisionSnapshotUnavailable();
}

function makeScratch(root: string) {
  try {
    return mkdtempSync(join(root, "lohra-supervision-"));
  } catch {
    throw new ChatSupervisionSnapshotUnavailable();
  }
}

export function withChatSupervisionSnapshot<T>(
  path: string,
  run: (database: Database.Database, original: Observation) => T,
): T {
  const root = scratchRoot(path);
  for (let attempt = 0; attempt < attempts; attempt++) {
    const before = observe(path);
    if (before.main.size + (before.wal?.size ?? 0n) > maxBytes)
      throw new ChatSupervisionSnapshotUnavailable();
    const temporary = makeScratch(root);
    try {
      if (!copy(path, temporary, before) || !sameSnapshot(before, observe(path))) continue;
      const staged = join(temporary, "state.db");
      validateWal(staged, before);
      const database = new Database(staged, { readonly: true, fileMustExist: true, timeout: 50 });
      try {
        database.defaultSafeIntegers(true);
        database.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
        return database
          .transaction(() => {
            if (database.pragma("quick_check(1)", { simple: true }) !== "ok")
              throw new Error("CHAT_SUPERVISION_STATE");
            return run(database, before);
          })
          .deferred();
      } finally {
        database.close();
      }
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }
  throw new ChatSupervisionSnapshotUnavailable();
}
