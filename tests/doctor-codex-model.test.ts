import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "vitest";

import { enable } from "../src/auth/index.js";
import { runCli, type CliIo } from "../src/cli.js";
import { fixtureRoot, itWithAcl as test } from "./helpers/windows-auth-fixtures.js";

function fixture(options: { login?: boolean; environment?: Record<string, string> } = {}) {
  const base = fixtureRoot("lohra-doctor-codex-");
  const home = join(base, ".lohra");
  const codex = join(base, "codex");
  enable(home);
  mkdirSync(codex);
  if (options.login !== false) {
    const payload = Buffer.from(JSON.stringify({ exp: 4_000_000_000 })).toString("base64url");
    const tokens = { access_token: `fake.${payload}.sig`, account_id: "fixture" };
    writeFileSync(join(codex, "auth.json"), JSON.stringify({ tokens }));
  }
  const stdout: string[] = [];
  const io: CliIo = {
    environment: {
      HOME: base,
      LOHRA_HOME: home,
      CODEX_HOME: codex,
      PATH: base,
      ...options.environment,
    },
    stdout: (text) => stdout.push(text),
    stderr: () => undefined,
    probeOllama: () => Promise.resolve(false),
  };
  async function doctor() {
    stdout.length = 0;
    const rc = await runCli(["doctor", "--json"], io);
    const report = JSON.parse(stdout.join("")) as {
      checks: { name: string; state: string; remedy: string }[];
      environment: { usable: boolean; auth_route: string };
      ok: boolean;
      exit_code: number;
    };
    expect(report.environment.auth_route).toBe("subscription");
    return { rc, ...report };
  }
  async function init() {
    stdout.length = 0;
    expect(await runCli(["init", "--no-input"], io)).toBe(0);
    return stdout.join("");
  }
  return { codex, doctor, init };
}

for (const environment of [{}, { ANTHROPIC_API_KEY: "fixture-anthropic-key" }]) {
  test(`#1005: assinatura sem modelo, chaves extras ${Object.keys(environment).join() || "nenhuma"}`, async () => {
    const { codex, doctor, init } = fixture({ environment });
    const report = await doctor();
    expect(report).toMatchObject({
      rc: 2,
      exit_code: 2,
      ok: false,
      environment: { usable: false, chat_default_provider: "openai-codex" },
    });
    const failures = report.checks.filter((check) => check.state === "fail");
    expect(failures).toMatchObject([{ name: "codex_model" }]);
    const remedy = failures[0]?.remedy ?? "";
    expect(remedy).toContain("--model");
    expect(remedy).toContain("model =");
    expect(remedy).toContain("config.toml");
    expect(remedy).toContain("run `codex` once");
    const summary = await init();
    expect(summary).not.toMatch(/^ready —/m);
    expect(summary).toContain(remedy);
    expect(readdirSync(codex)).toEqual(["auth.json"]);
  });
}

for (const source of ["config", "catalog"] as const) {
  test(`#1005: a mesma assinatura fica pronta com modelo via ${source}`, async () => {
    const { codex, doctor, init } = fixture();
    expect((await doctor()).environment.usable).toBe(false);
    if (source === "config") writeFileSync(join(codex, "config.toml"), 'model = "fixture-model"');
    else
      writeFileSync(
        join(codex, "models_cache.json"),
        JSON.stringify({ models: [{ slug: "fixture-model" }] }),
      );
    expect(await doctor()).toMatchObject({ rc: 0, ok: true, environment: { usable: true } });
    expect(await init()).toContain("ready — OpenAI/Codex");
  });
}

test("#1005: assinatura com modelo explícito da rota dispensa o catálogo", async () => {
  const { doctor, init } = fixture({ environment: { LOHRA_MODEL_OPENAI_CODEX: "fixture-model" } });
  expect(await doctor()).toMatchObject({ rc: 0, ok: true, environment: { usable: true } });
  expect(await init()).toContain("ready — OpenAI/Codex");
});

test("#1005: sem login, doctor pede autenticação antes do modelo", async () => {
  const { doctor, init } = fixture({ login: false });
  const report = await doctor();
  expect(await init()).toContain("codex login");
  expect(report).toMatchObject({ rc: 2, ok: false, environment: { usable: false } });
  const failures = report.checks.filter((check) => check.state === "fail");
  expect(failures).toHaveLength(1);
  expect(failures[0]?.remedy).toContain("codex login");
});
