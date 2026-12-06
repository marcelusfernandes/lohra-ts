import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { discoverInstructions, findProjectRoot } from "../src/context/discovery.js";
import { readFileTool } from "../src/tools/filesystem.js";

let sandbox: string;
let home: string;
let project: string;
let cwd: string;
const homeVariable = process.platform === "win32" ? "USERPROFILE" : "HOME";

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "lohra-1071-")));
  home = join(sandbox, "home");
  // A home é o 25º candidato. Nenhum marcador da máquina entra na busca.
  project = join(home, "d/".repeat(22), "app");
  cwd = join(project, "src");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(home, ".claude"));
  vi.stubEnv(homeVariable, home);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(sandbox, { recursive: true, force: true });
});

it("usa o próprio caminho sem marcador, mesmo se ainda não existir", () => {
  expect(findProjectRoot(cwd)).toBe(cwd);
  const missing = join(project, "missing");
  expect(findProjectRoot(missing)).toBe(missing);
});

it("reconhece a home por um alias e respeita a raiz de build", () => {
  const alias = join(sandbox, "alias");
  symlinkSync(home, alias, "junction");
  vi.stubEnv(homeVariable, alias);
  writeFileSync(join(project, "package.json"), "{}");
  expect(findProjectRoot(cwd)).toBe(project);
});

it("aplica à home o mesmo resolvedor usado na busca", () => {
  const virtual = join(sandbox, "virtual");
  vi.stubEnv(homeVariable, virtual);
  expect(findProjectRoot(cwd, (path) => (path === virtual ? home : path))).toBe(cwd);
});

it("não inclui instruções acima do projeto", () => {
  writeFileSync(join(home, "CLAUDE.md"), "externo");
  writeFileSync(join(project, "package.json"), "{}");
  writeFileSync(join(project, "AGENTS.md"), "interno");
  expect(discoverInstructions(cwd)).toEqual([["AGENTS.md", "interno"]]);
});

it("read_file marca somente o arquivo externo como untrusted", () => {
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
  const external = join(home, "externo.txt");
  const internal = join(project, "package.json");
  writeFileSync(external, "externo");
  writeFileSync(internal, "{}");
  expect(JSON.parse(readFileTool({ path: external }))).toMatchObject({
    data: "externo",
    untrusted: true,
  });
  expect(JSON.parse(readFileTool({ path: internal }))).toEqual({
    ok: true,
    data: "{}",
    path: internal,
    truncated: false,
  });
});

it.each([".git", ".hg"])("preserva a precedência de %s na própria home", (marker) => {
  mkdirSync(join(home, marker));
  writeFileSync(join(project, "package.json"), "{}");
  expect(findProjectRoot(cwd)).toBe(home);
  expect(findProjectRoot(join(cwd, "extra"))).toBe(project);
});

it("preserva .claude local antes de um marcador de build mais próximo", () => {
  mkdirSync(join(project, ".claude"));
  writeFileSync(join(cwd, "package.json"), "{}");
  expect(findProjectRoot(cwd)).toBe(project);
});
