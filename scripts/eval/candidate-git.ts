import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { physicalRoot, temporaryAreas, tree } from "./candidate-files.js";
import {
  type Budget,
  CandidateError,
  checkedPath,
  fault,
  overlaps,
  quota,
  refuse,
} from "./candidate-policy.js";

type Entry = Readonly<{ path: string; mode: string; oid: string }>;

const info = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });

// Diretório de controle novo. Apenas os objetos locais e o índice da origem
// são entradas do Git. O projeto não fornece config, refs, filtros nem hooks.
export function gitView(source: string, view: string, verifyRoots: () => void) {
  const dot = join(source, ".git");
  const objects = join(dot, "objects");
  const index = join(dot, "index");
  mkdirSync(join(view, "refs"));
  writeFileSync(join(view, "HEAD"), "ref: refs/heads/unused\n", { flag: "wx" });

  function metadata() {
    verifyRoots();
    if (!info(dot)?.isDirectory() || !info(objects)?.isDirectory()) refuse("repository");
    const file = info(index);
    if (!file?.isFile() || file.nlink !== 1n || file.size > 64n * 1024n * 1024n) refuse("index");
    const dir = join(objects, "info");
    if (info(dir) && (!info(dir)?.isDirectory() || info(join(dir, "alternates"))))
      refuse("repository");
    if (info(join(dot, "index.lock"))) refuse("index-busy");
    return [file.dev, file.ino, file.ctimeNs, file.mtimeNs, file.size].join(":");
  }

  const env = {
    PATH: "/usr/bin:/bin",
    HOME: view,
    TMPDIR: view,
    LC_ALL: "C",
    GIT_DIR: view,
    GIT_OBJECT_DIRECTORY: objects,
    GIT_INDEX_FILE: index,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_TERMINAL_PROMPT: "0",
  };

  async function git(b: Budget, args: string[], maxBuffer: number, input?: string) {
    metadata();
    const timeout = b.remaining();
    try {
      const output = await new Promise<Buffer>((resolve, reject) => {
        const child = execFile(
          "/usr/bin/git",
          ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
          {
            cwd: view,
            env,
            encoding: "buffer",
            timeout,
            maxBuffer,
            killSignal: "SIGKILL",
            signal: b.signal,
          },
          (error, stdout, stderr) => {
            if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
              reject(new CandidateError("git-volume"));
            else if (error || stderr.length)
              reject(new CandidateError(error?.killed ? "timeout" : "git"));
            else resolve(stdout);
          },
        );
        child.stdin?.on("error", () => {
          reject(new CandidateError("git-input"));
        });
        child.stdin?.end(input);
      });
      b.remaining();
      return output;
    } catch (error) {
      b.remaining();
      if (error instanceof CandidateError) throw error;
      refuse("git");
    }
  }

  // Sem pathspec: a equivalência de nomes do Git pode divergir da do
  // volume. Só os nomes transitam aqui. OIDs e bytes continuam restritos.
  async function projected(b: Budget, where: "tree" | "index") {
    const args =
      where === "tree"
        ? ["ls-tree", "--full-tree", "--name-only", "-rz", b.reference]
        : ["ls-files", "--sparse", "-z"];
    const names = await git(b, args, 16 * 1024 * 1024);
    verifyRoots();
    const probes = temporaryAreas(physicalRoot(view));
    try {
      const probe = probes.create();
      if (info(source)?.dev !== probe.dev) refuse("volume");
      const selection = project(names, where, b, probe);
      probes.clean();
      return selection;
    } catch (error) {
      try {
        probes.clean();
      } catch {
        throw fault(error, true);
      }
      if (error instanceof CandidateError) throw error;
      refuse("volume-probe");
    }
  }

  async function staged(b: Budget) {
    const before = metadata();
    const selected = await projected(b, "index");
    const raw = await git(
      b,
      ["--literal-pathspecs", "ls-files", "--stage", "-t", "--sparse", "-z", "--", ...b.scope],
      listingLimit(b),
    );
    const index = entries(raw, true, b, selected);
    // ls-files mostra o mesmo objeto para git add -N e para um vazio já
    // adicionado. A árvore efetiva do índice omite a intenção de adicionar.
    const effective = await git(
      b,
      [
        "--literal-pathspecs",
        "diff-index",
        "--cached",
        "--ita-invisible-in-index",
        "--no-renames",
        "--name-only",
        "-z",
        emptyTree,
        "--",
        ...b.scope,
      ],
      listingLimit(b),
    );
    if (before !== metadata()) refuse("index-changed");
    if (!samePaths(index, effective)) refuse("index-intent");
    return index;
  }

  async function snapshot(b: Budget) {
    const initial = metadata();
    const type = await git(b, ["cat-file", "-t", b.reference], 64);
    if (type.toString() !== "commit\n") refuse("reference");
    const selected = await projected(b, "tree");
    const listing = await git(
      b,
      ["--literal-pathspecs", "ls-tree", "--full-tree", "-rz", b.reference, "--", ...b.scope],
      listingLimit(b),
    );
    const base = entries(listing, false, b, selected);
    const index = await staged(b);
    const ids = [...new Set([...base, ...index].map((row) => row.oid))];
    const blobs = new Map<string, Buffer>();
    if (ids.length) {
      const request = ids.join("\n") + "\n";
      const headers = await git(b, ["cat-file", "--batch-check"], ids.length * 80, request);
      const sizes = new Map<string, number>();
      const lines = headers.toString().split("\n");
      for (const [i, id] of ids.entries()) {
        const [oid, kind, size] = lines[i]?.split(" ") ?? [];
        if (oid !== id || kind !== "blob" || !size) refuse("object");
        sizes.set(id, Number(size));
      }
      for (const rows of [base, index]) {
        const charge = quota(b);
        for (const row of rows) charge(sizes.get(row.oid) ?? -1);
      }
      const raw = await git(
        b,
        ["cat-file", "--batch"],
        2 * b.limits.maxBytes + ids.length * 80,
        request,
      );
      let offset = 0;
      for (const id of ids) {
        b.remaining();
        const size = sizes.get(id);
        const end = raw.indexOf(10, offset);
        if (
          size === undefined ||
          end < 0 ||
          raw.toString("ascii", offset, end) !== id + " blob " + String(size)
        )
          refuse("object");
        const bytes = raw.subarray(end + 1, end + 1 + size);
        if (
          bytes.length !== size ||
          createHash("sha1")
            .update("blob " + String(size) + "\0")
            .update(bytes)
            .digest("hex") !== id
        )
          refuse("object");
        offset = end + size + 2;
        if (raw[offset - 1] !== 10) refuse("object");
        blobs.set(id, bytes);
      }
      if (offset !== raw.length) refuse("object");
    }
    const files = base.map(({ path, oid, mode }) => {
      const bytes = blobs.get(oid);
      if (!bytes) refuse("object");
      return { path, mode: mode === "100755" ? 0o755 : 0o644, bytes };
    });
    if (initial !== metadata()) refuse("index-changed");
    return { base: tree(files), index };
  }
  return { snapshot, staged };
}

function listingLimit(b: Budget) {
  return (b.limits.maxFiles + 1) * 1200;
}

function entries(
  raw: Buffer,
  index: boolean,
  b: Budget,
  selected: ReadonlySet<string>,
): readonly Entry[] {
  if (!isUtf8(raw) || (raw.length && raw.at(-1) !== 0)) refuse("git-path");
  const result: Entry[] = [];
  const seen = new Set<string>();
  for (const line of raw.toString().split("\0").slice(0, -1)) {
    b.remaining();
    if (result.length >= b.limits.maxFiles) refuse("file-count");
    const tab = line.indexOf("\t");
    const head = line.slice(0, tab);
    const match = (
      index ? /^H (100644|100755) ([0-9a-f]{40}) 0$/u : /^(100644|100755) blob ([0-9a-f]{40})$/u
    ).exec(head);
    if (!match?.[1] || !match[2] || tab < 0) refuse(index ? "index-entry" : "tree-entry");
    const path = checkedPath(line.slice(tab + 1));
    if (seen.has(path) || !selected.has(path)) refuse("git-path");
    seen.add(path);
    result.push(Object.freeze({ path, mode: match[1], oid: match[2] }));
  }
  if (seen.size !== selected.size) refuse("git-path");
  return Object.freeze(result);
}

const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

function samePaths(entries: readonly Entry[], raw: Buffer) {
  if (!isUtf8(raw) || (raw.length && raw.at(-1) !== 0)) refuse("git-path");
  const names = raw.toString().split("\0").slice(0, -1);
  const expected = new Set(entries.map((entry) => entry.path));
  return names.length === expected.size && names.every((name) => expected.delete(name));
}

// A sonda contém apenas diretórios vazios para os componentes autorizados.
// As outras grafias são consultadas com lstat de UM nome nessa pasta
// privada, sem usar caminhos do checkout nem alvos de links do Git.
interface Prefix {
  target?: string;
  children: Map<bigint, Prefix>;
}

function project(
  raw: Buffer,
  where: "tree" | "index",
  b: Budget,
  probe: ReturnType<typeof physicalRoot>,
) {
  if (!isUtf8(raw)) refuse("git-path");
  const keys = new Map<string, bigint | null>();
  const root: Prefix = { children: new Map() };
  function inode(name: string, create: boolean) {
    if (!name || name === "." || name === "..") refuse("git-path");
    const cached = keys.get(name);
    if (cached !== undefined) return cached;
    const path = join(probe.path, name);
    if (create && !info(path)) mkdirSync(path, { mode: 0o700 });
    const row = info(path);
    if (row && (row.dev !== probe.dev || !row.isDirectory())) refuse("volume-probe");
    const key = row?.ino ?? null;
    if (keys.size < 65536) keys.set(name, key);
    return key;
  }

  // Indexar por identidade em cada nível evita confundir um nome em outro
  // ramo. Vale inclusive para prefixos que já não existem na origem.
  for (const path of b.scope) {
    let prefix = root;
    for (const component of path.split("/")) {
      b.remaining();
      const key = inode(component, true);
      if (key === null) refuse("volume-probe");
      if (prefix.target) refuse("scope");
      let next: Prefix | undefined = prefix.children.get(key);
      if (!next) {
        next = { children: new Map() };
        prefix.children.set(key, next);
      }
      prefix = next;
    }
    if (prefix.target || prefix.children.size) refuse("scope");
    prefix.target = path;
  }

  function included(path: string) {
    let prefix = root;
    for (const component of path.split("/")) {
      const key = inode(component, false);
      if (key === null) return false;
      const next: Prefix | undefined = prefix.children.get(key);
      if (!next) return false;
      if (next.target) {
        if (!overlaps(next.target, path)) refuse("git-path");
        return true;
      }
      prefix = next;
    }
    // ls-files e ls-tree -r enumeram folhas. Uma folha onde o escopo
    // pressupõe um diretório impede a projeção, independentemente do modo.
    refuse(where + "-ancestor");
  }

  const selected = new Set<string>();
  let count = 0;
  for (let start = 0; start < raw.length;) {
    b.remaining();
    if (++count > 262144) refuse("git-count");
    const end = raw.indexOf(0, start);
    if (end <= start || end - start > 4096) refuse("git-path");
    const path = raw.toString("utf8", start, end);
    if (included(path)) {
      selected.add(path);
      if (selected.size > b.limits.maxFiles) refuse("file-count");
    }
    start = end + 1;
  }
  probe.verify();
  return selected;
}
