import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tree } from "./candidate-files.js";
import {
  type Budget,
  CandidateError,
  checkedPath,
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
    GIT_LITERAL_PATHSPECS: "1",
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
            if (error || stderr.length)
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

  async function staged(b: Budget) {
    const before = metadata();
    const raw = await git(
      b,
      ["ls-files", "--stage", "-t", "--sparse", "-z", "--", ...b.scope],
      listingLimit(b),
    );
    if (before !== metadata()) refuse("index-changed");
    return entries(raw, true, b);
  }

  async function snapshot(b: Budget) {
    const initial = metadata();
    const type = await git(b, ["cat-file", "-t", b.reference], 64);
    if (type.toString() !== "commit\n") refuse("reference");
    const listing = await git(
      b,
      ["ls-tree", "--full-tree", "-rz", b.reference, "--", ...b.scope],
      listingLimit(b),
    );
    const base = entries(listing, false, b);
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

function entries(raw: Buffer, index: boolean, b: Budget): readonly Entry[] {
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
    if (seen.has(path) || !b.scope.some((prefix) => overlaps(prefix, path))) refuse("git-path");
    seen.add(path);
    result.push(Object.freeze({ path, mode: match[1], oid: match[2] }));
  }
  return Object.freeze(result);
}
