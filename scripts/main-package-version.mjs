import { execFileSync } from "node:child_process";
import console from "node:console";
import { createHash } from "node:crypto";
import {
  constants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { URL } from "node:url";

const ARCHIVE = "source.tar";
const ORIGIN = "origin.json";
const BUILDER = "main-package.mjs";
const MAIN = "refs/remotes/origin/main";
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const REVISION = /^[0-9a-f]{40}$/;
const OFFICIAL_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function git(args, options = {}) {
  return execFileSync("git", ["--no-replace-objects", ...args], options);
}

function gitText(args) {
  return git(args, { encoding: "utf8" }).trim();
}

function originDigest(revision, sequence, archive) {
  return createHash("sha256").update(`${revision}\n${sequence}\n`).update(archive).digest("hex");
}

function exportMain(destination, source) {
  if (gitText(["rev-parse", "--is-shallow-repository"]) !== "false") {
    throw new Error("MAIN_PACKAGE_SHALLOW: fetch the full main history before exporting");
  }

  const main = gitText(["rev-parse", "--verify", `${MAIN}^{commit}`]);
  const revision = gitText([
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${source ?? main}^{commit}`,
  ]);
  const history = gitText(["rev-list", "--first-parent", main]).split("\n");
  const position = history.indexOf(revision);
  if (position === -1 || !REVISION.test(revision)) {
    throw new Error(`MAIN_PACKAGE_NOT_FIRST_PARENT: ${revision} is outside the line of ${MAIN}`);
  }

  const sequence = history.length - position;
  const archive = git(["archive", "--format=tar", revision], { maxBuffer: MAX_ARCHIVE_BYTES });
  const origin = { revision, sequence, digest: originDigest(revision, sequence, archive) };
  mkdirSync(destination);
  try {
    writeFileSync(join(destination, ARCHIVE), archive);
    writeFileSync(join(destination, ORIGIN), `${JSON.stringify(origin, null, 2)}\n`);
    copyFileSync(new URL(import.meta.url), join(destination, BUILDER));
  } catch (error) {
    rmSync(destination, { recursive: true, force: true });
    throw error;
  }
  console.log(`exported ${revision} (main ${sequence}) to ${destination}`);
}

function readExport(bundle) {
  let origin;
  let archive;
  try {
    origin = JSON.parse(readFileSync(join(bundle, ORIGIN), "utf8"));
    const archivePath = join(bundle, ARCHIVE);
    const { size } = statSync(archivePath);
    if (size > MAX_ARCHIVE_BYTES) throw new Error("source archive exceeds 128 MiB");
    archive = readFileSync(archivePath);
  } catch (error) {
    throw new Error(
      `MAIN_PACKAGE_ORIGIN: expected ${ORIGIN} and ${ARCHIVE} in ${bundle}: ${error.message}`,
      {
        cause: error,
      },
    );
  }

  if (
    origin === null ||
    typeof origin !== "object" ||
    typeof origin.revision !== "string" ||
    !REVISION.test(origin.revision) ||
    !Number.isSafeInteger(origin.sequence) ||
    origin.sequence < 1 ||
    origin.digest !== originDigest(origin.revision, origin.sequence, archive)
  ) {
    throw new Error(
      "MAIN_PACKAGE_ORIGIN_MISMATCH: origin and archive must come from the same export",
    );
  }
  return { revision: origin.revision, sequence: origin.sequence, archive };
}

function developmentBase(officialVersion) {
  const parts = typeof officialVersion === "string" ? OFFICIAL_VERSION.exec(officialVersion) : null;
  if (parts === null) {
    throw new Error("MAIN_PACKAGE_VERSION: expected a plain official version in package.json");
  }

  const [, major, minor, patch] = parts;
  if (major === "0" && Number(minor) < 9) return "0.9.0";
  return `${major}.${minor}.${BigInt(patch) + 1n}`;
}

function packMain(bundle, destination, offline) {
  const { revision, sequence, archive } = readExport(bundle);
  const stage = mkdtempSync(join(tmpdir(), "lohra-main-package-"));
  try {
    const source = join(stage, "source");
    const output = join(stage, "output");
    mkdirSync(source);
    mkdirSync(output);
    execFileSync("tar", ["-xf", "-", "-C", source], { input: archive });

    const manifestPath = join(source, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (manifest?.name !== "lohra-ts") {
      throw new Error("MAIN_PACKAGE_MANIFEST: expected the Lohra package");
    }
    const version = `${developmentBase(manifest.version)}-dev.${sequence}+${revision.slice(0, 8)}`;

    const options = {
      cwd: source,
      env: { ...process.env, LOHRA_SKIP_PREPARE: "1" },
      stdio: "inherit",
    };
    execFileSync(
      "npm",
      ["ci", "--no-audit", "--no-fund", ...(offline ? ["--offline"] : [])],
      options,
    );
    execFileSync("npm", ["run", "build"], options);
    writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
    execFileSync("npm", ["pack", "--offline", "--pack-destination", output], options);

    const files = readdirSync(output);
    const [filename] = files;
    if (files.length !== 1 || !filename.endsWith(".tgz")) {
      throw new Error("MAIN_PACKAGE_TARBALL: npm pack did not produce one tarball");
    }
    const target = join(destination, filename);
    copyFileSync(join(output, filename), target, constants.COPYFILE_EXCL);
    console.log(`lohra ${version}: ${target}`);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

try {
  const [action, path, target, flag, ...extra] = process.argv.slice(2);
  if (action === "export" && path !== undefined && flag === undefined) {
    exportMain(resolve(path), target);
  } else if (
    action === "pack" &&
    path !== undefined &&
    target !== undefined &&
    (flag === undefined || flag === "--offline") &&
    extra.length === 0
  ) {
    packMain(resolve(path), resolve(target), flag === "--offline");
  } else {
    throw new Error(
      "usage: main-package.mjs export <new-bundle-dir> [revision] or pack <bundle-dir> <output-dir> [--offline]",
    );
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
