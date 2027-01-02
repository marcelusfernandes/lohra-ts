import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

const tool = fileURLToPath(new URL("../scripts/main-package-version.mjs", import.meta.url));
let root: string;
let repo: string;
let first: string;
let second: string;
let npmEnvironment: NodeJS.ProcessEnv;

function run(executable: string, args: readonly string[], cwd: string, env = process.env) {
  return spawnSync(executable, args, { cwd, env, encoding: "utf8", timeout: 30_000 });
}

function checked(result: ReturnType<typeof run>): string {
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(result.error?.message ?? result.stderr);
  }
  return result.stdout.trim();
}

function git(...args: string[]): string {
  return checked(
    run("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], repo),
  );
}

function toolCommand(args: readonly string[], cwd = repo) {
  return run(process.execPath, [tool, ...args], cwd, npmEnvironment);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "lohra-main-version-"));
  npmEnvironment = {
    ...process.env,
    npm_config_offline: "true",
    npm_config_cache: join(root, "npm-cache"),
    npm_config_userconfig: join(root, "user.npmrc"),
    npm_config_globalconfig: join(root, "global.npmrc"),
  };
  repo = join(root, "repo");
  mkdirSync(repo);
  git("init", "-b", "main");
  git("config", "user.name", "Lohra Test");
  git("config", "user.email", "lohra@example.invalid");

  const manifest = {
    name: "lohra-ts",
    version: "0.3.0",
    type: "module",
    bin: { lohra: "dist/cli.js" },
    files: ["dist/"],
    scripts: { build: "node build.mjs" },
  };
  writeFileSync(join(repo, "package.json"), JSON.stringify(manifest));
  writeFileSync(
    join(repo, "package-lock.json"),
    JSON.stringify({ lockfileVersion: 3, packages: { "": manifest }, version: manifest.version }),
  );
  writeFileSync(
    join(repo, "build.mjs"),
    `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("dist", { recursive: true });
writeFileSync("dist/cli.js", "#!/usr/bin/env node\\n" +
  "import { createRequire } from 'node:module';\\n" +
  "console.log('lohra ' + createRequire(import.meta.url)('../package.json').version);\\n");
`,
  );
  git("add", ".");
  git("commit", "-m", "first");
  first = git("rev-parse", "HEAD");
  git("branch", "parallel");
  git("commit", "--allow-empty", "-m", "second");
  second = git("rev-parse", "HEAD");
  git("switch", "parallel");
  git("commit", "--allow-empty", "-m", "parallel");
  git("switch", "main");
  git("merge", "--no-ff", "parallel", "-m", "merge");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function pack(bundle: string, destination: string): string {
  mkdirSync(destination);
  checked(
    run(
      process.execPath,
      [join(bundle, "main-package.mjs"), "pack", bundle, destination, "--offline"],
      destination,
      npmEnvironment,
    ),
  );
  const files = readdirSync(destination);
  expect(files).toHaveLength(1);
  return join(destination, files[0] as string);
}

function install(tarball: string, prefix: string): string {
  checked(
    run(
      "npm",
      ["install", "-g", "--offline", "--no-audit", "--no-fund", "--prefix", prefix, tarball],
      root,
      npmEnvironment,
    ),
  );
  return join(prefix, "bin", "lohra");
}

it("pins two first-parent revisions through export, pack, install and reinstall", () => {
  const manifest = readFileSync(join(repo, "package.json"), "utf8");
  const lock = readFileSync(join(repo, "package-lock.json"), "utf8");
  const firstBundle = join(root, "first");
  const secondBundle = join(root, "second");
  checked(toolCommand(["export", firstBundle, first]));
  checked(toolCommand(["export", secondBundle, second]));
  const a = pack(firstBundle, join(root, "pack-a"));
  const b = pack(secondBundle, join(root, "pack-b"));
  const reinstallA = pack(firstBundle, join(root, "pack-again"));
  const prefix = join(root, "prefix-a");
  const installedA = install(a, prefix);
  const installedB = install(b, join(root, "prefix-b"));

  const expectedA = `lohra 0.9.0-dev.1+${first.slice(0, 8)}`;
  const otherRepo = join(root, "other-repo");
  mkdirSync(otherRepo);
  checked(run("git", ["init"], otherRepo));
  writeFileSync(join(otherRepo, "package.json"), '{"version":"23.0.0"}');
  expect(checked(run(installedA, ["--version"], otherRepo))).toBe(expectedA);
  expect(checked(run(process.execPath, [installedB, "--version"], root, { PATH: "" }))).toBe(
    `lohra 0.9.0-dev.2+${second.slice(0, 8)}`,
  );
  expect(reinstallA.split("/").at(-1)).toBe(a.split("/").at(-1));
  const installedAgain = install(reinstallA, prefix);
  expect(checked(run(process.execPath, [installedAgain, "--version"], root, { PATH: "" }))).toBe(
    expectedA,
  );

  expect(readFileSync(join(repo, "package.json"), "utf8")).toBe(manifest);
  expect(readFileSync(join(repo, "package-lock.json"), "utf8")).toBe(lock);
}, 55_000);

it("rejects an off-main parent, missing provenance and a mismatched export", () => {
  const offMain = toolCommand(["export", join(root, "off-main"), "parallel"]);
  expect(offMain.status).not.toBe(0);
  expect(offMain.stderr).toContain("MAIN_PACKAGE_NOT_FIRST_PARENT");

  const shallow = join(root, "shallow");
  checked(run("git", ["clone", "--depth", "1", `file://${repo}`, shallow], root));
  const noHistory = toolCommand(["export", join(root, "shallow-export")], shallow);
  expect(noHistory.status).not.toBe(0);
  expect(noHistory.stderr).toContain("MAIN_PACKAGE_SHALLOW");

  const noOrigin = toolCommand(["pack", root, root], root);
  expect(noOrigin.status).not.toBe(0);
  expect(noOrigin.stderr).toContain("MAIN_PACKAGE_ORIGIN");

  const wrong = join(root, "wrong");
  checked(toolCommand(["export", wrong, first]));
  const path = join(wrong, "origin.json");
  const origin = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  writeFileSync(path, JSON.stringify({ ...origin, revision: second }));
  const mismatched = toolCommand(["pack", wrong, root], root);
  expect(mismatched.status).not.toBe(0);
  expect(mismatched.stderr).toContain("MAIN_PACKAGE_ORIGIN_MISMATCH");
});

it("keeps npm pack official with a plain installed version", () => {
  checked(run("npm", ["run", "build"], repo, npmEnvironment));
  const destination = join(root, "official");
  mkdirSync(destination);
  checked(run("npm", ["pack", "--pack-destination", destination], repo, npmEnvironment));
  expect(readdirSync(destination)).toEqual(["lohra-ts-0.3.0.tgz"]);
  const installed = install(join(destination, "lohra-ts-0.3.0.tgz"), join(root, "prefix-official"));
  expect(checked(run(process.execPath, [installed, "--version"], root, { PATH: "" }))).toBe(
    "lohra 0.3.0",
  );
});

it("advances the development base after the official version enters main", () => {
  const manifestPath = join(repo, "package.json");
  const lockPath = join(repo, "package-lock.json");
  for (const path of [manifestPath, lockPath]) {
    const content = readFileSync(path, "utf8").replaceAll('"0.3.0"', '"0.9.0"');
    writeFileSync(path, content);
  }
  git("add", "package.json", "package-lock.json");
  git("commit", "-m", "set official version");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const revision = git("rev-parse", "HEAD");
  const bundle = join(root, "next-patch");
  checked(toolCommand(["export", bundle]));
  const tarball = pack(bundle, join(root, "pack-next-patch"));
  const installed = install(tarball, join(root, "prefix-next-patch"));
  expect(checked(run(process.execPath, [installed, "--version"], root, { PATH: "" }))).toBe(
    `lohra 0.9.1-dev.4+${revision.slice(0, 8)}`,
  );
}, 35_000);
