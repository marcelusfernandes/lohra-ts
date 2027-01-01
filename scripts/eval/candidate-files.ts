import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import {
  CandidateError,
  type Budget,
  checkedPath,
  fingerprint,
  quota,
  refuse,
} from "./candidate-policy.js";

const stat = (p: string) => lstatSync(p, { bigint: true });
const same = (a: string, b: string) =>
  process.platform === "darwin" ? a.normalize("NFC") === b.normalize("NFC") : a === b;

// O_NOFOLLOW só protege o último componente. No Darwin, O_NOFOLLOW_ANY
// (sys/fcntl.h) estende essa restrição ao caminho todo na abertura.
const noLinks = process.platform === "darwin" ? 0x20000000 : constants.O_NOFOLLOW;
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | noLinks;

function stamp(row: BigIntStats) {
  return [row.dev, row.ino, row.mode, row.nlink, row.size, row.ctimeNs, row.mtimeNs].join(":");
}

export function physicalRoot(input: string) {
  if (
    !isAbsolute(input) ||
    input.split("/").includes("..") ||
    input === "/" ||
    input !== resolve(input)
  )
    refuse("root");
  const expected =
    process.platform === "darwin" ? input.replace(/^\/(var|tmp)(?=\/|$)/u, "/private/$1") : input;
  const path = realpathSync.native(input);
  if (!same(path, expected)) refuse("root");
  const initial = stat(path);
  if (!initial.isDirectory()) refuse("root");
  return {
    path,
    dev: initial.dev,
    verify() {
      const current = stat(path);
      if (
        !current.isDirectory() ||
        current.ino !== initial.ino ||
        current.dev !== initial.dev ||
        !same(realpathSync.native(path), path)
      )
        refuse("directory-changed");
    },
  };
}

type Root = ReturnType<typeof physicalRoot>;

export function temporaryAreas(parent: Root) {
  const owned: { root: Root; fd: number }[] = [];
  let closed = false;
  let failed = false;
  function create() {
    parent.verify();
    const path = mkdtempSync(join(parent.path, "lohra-"));
    // Guardar o descritor evita reutilização do inode antes da limpeza.
    try {
      const root = physicalRoot(path);
      const fd = openSync(path, directoryFlags);
      owned.push({ root, fd });
      root.verify();
      return root;
    } catch (error) {
      if (!owned.some((area) => area.root.path === path))
        throw new CandidateError("temporary", true);
      throw error;
    }
  }

  function clean() {
    if (failed) throw new CandidateError("cleanup", true);
    if (closed) return;
    closed = true;
    for (const { root, fd } of owned) {
      try {
        parent.verify();
        root.verify();
        rmSync(root.path, { recursive: true });
      } catch {
        failed = true;
      } finally {
        try {
          closeSync(fd);
        } catch {
          failed = true;
        }
      }
    }
    if (failed) throw new CandidateError("cleanup", true);
  }
  return {
    create,
    clean,
    check() {
      if (closed) refuse("closed");
      parent.verify();
      for (const { root } of owned) root.verify();
    },
  };
}

export interface InputFile {
  path: string;
  mode: number;
  bytes: Buffer;
}

function parents(path: string) {
  const result: string[] = [];
  for (let p = dirname(path); p !== "."; p = dirname(p)) result.unshift(p);
  return result;
}

export function tree(entries: InputFile[], directories: Iterable<string> = []) {
  const dirs = new Set(directories);
  const files = entries.slice().sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const file of files) for (const dir of parents(file.path)) dirs.add(dir);
  const names = [...dirs].sort();
  const rows = files.map(({ path, mode, bytes }) => [
    path,
    mode,
    createHash("sha256").update(bytes).digest("hex"),
  ]);
  return { files, dirs: names, digest: fingerprint([names, rows]) };
}
type Tree = ReturnType<typeof tree>;

function read(path: string, initial: BigIntStats) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | noLinks);
  try {
    const expected = stamp(initial);
    if (stamp(fstatSync(fd, { bigint: true })) !== expected) refuse("file-changed");
    const size = Number(initial.size);
    const bytes = Buffer.alloc(size + 1);
    if (
      readSync(fd, bytes, 0, bytes.length, 0) !== size ||
      stamp(fstatSync(fd, { bigint: true })) !== expected ||
      stamp(stat(path)) !== expected
    )
      refuse("file-changed");
    return bytes.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}

// A origem só abre os caminhos autorizados. Nas cópias a inspeção cobre
// a raiz inteira, inclusive inclusões após a preparação.
export function inventory(root: Root, b: Budget, source = false) {
  root.verify();
  const files: InputFile[] = [];
  const identities = new Map<string, string>();
  const dirs = new Set<string>();
  const charge = quota(b);

  function pin(name: string, row: BigIntStats) {
    if (row.dev !== root.dev || row.isSymbolicLink()) refuse("path");
    const path = join(root.path, name);
    if (!same(realpathSync.native(path), path)) refuse("path");
    const id = stamp(row);
    if (identities.has(name) && identities.get(name) !== id) refuse("path-changed");
    identities.set(name, id);
    if (identities.size > 4096) refuse("entry-count");
  }

  function visit(name: string, optional: boolean) {
    b.remaining();
    const path = join(root.path, name);
    const row = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!row && optional) return;
    if (!row) refuse("path-changed");
    pin(name, row);
    if (row.isDirectory()) {
      if (name) dirs.add(name);
      const handle = opendirSync(path);
      try {
        for (let child = handle.readSync(); child; child = handle.readSync()) {
          const raw = child.name;
          const entry = process.platform === "darwin" ? raw.normalize("NFC") : raw;
          visit(checkedPath(name ? name + "/" + entry : entry), false);
        }
      } finally {
        handle.closeSync();
      }
      if (stamp(stat(path)) !== stamp(row)) refuse("directory-changed");
    } else {
      if (!row.isFile() || row.nlink !== 1n || (row.mode & 0o7000n) !== 0n) refuse("file-type");
      charge(Number(row.size));
      files.push({ path: name, mode: Number(row.mode & 0o777n), bytes: read(path, row) });
    }
  }
  if (source) {
    pin("", stat(root.path));
    for (const target of b.scope) {
      let present = true;
      for (const name of parents(target)) {
        const row = lstatSync(join(root.path, name), { bigint: true, throwIfNoEntry: false });
        if (!row) {
          present = false;
          break;
        }
        if (!row.isDirectory()) refuse("path");
        pin(name, row);
      }
      if (present) visit(target, true);
    }
  } else visit("", false);
  root.verify();
  const content = tree(files, dirs);
  const identity = fingerprint([
    content.digest,
    [...identities].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ]);
  b.remaining();
  return { content, identity };
}

export function materialize(root: Root, input: Tree, b: Budget) {
  const created = new Map<string, string>();
  const written = new Map<string, string>();
  function destination(name: string) {
    b.remaining();
    root.verify();
    for (const dir of parents(name)) {
      const path = join(root.path, dir);
      if (created.get(dir) !== inode(stat(path)) || !same(realpathSync.native(path), path))
        refuse("directory-changed");
    }
    return join(root.path, name);
  }
  for (const name of input.dirs) {
    const path = destination(name);
    mkdirSync(path, { mode: 0o700 });
    created.set(name, inode(stat(path)));
  }
  for (const file of input.files) {
    const path = destination(file.path);
    const fd = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noLinks,
      0o600,
    );
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== root.dev) refuse("file-type");
      writeFileSync(fd, file.bytes);
      fchmodSync(fd, file.mode);
      const id = stamp(fstatSync(fd, { bigint: true }));
      if (id !== stamp(stat(path))) refuse("file-changed");
      written.set(path, id);
    } finally {
      closeSync(fd);
    }
  }
  const copy = inventory(root, b);
  if (copy.content.digest !== input.digest) refuse("copy");
  // A leitura final pode ter encontrado um novo arquivo com os mesmos bytes.
  root.verify();
  for (const [dir, id] of created) {
    b.remaining();
    if (inode(stat(join(root.path, dir))) !== id) refuse("directory-changed");
  }
  for (const [path, id] of written) {
    b.remaining();
    if (stamp(stat(path)) !== id) refuse("file-changed");
  }
  return copy.identity;
}

function inode(row: BigIntStats) {
  if (!row.isDirectory()) refuse("directory-changed");
  return row.dev.toString() + ":" + row.ino.toString();
}
