import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { preflightSubscription } from "../scripts/eval/acceptance-subscription.js";

describe("rota fechada da assinatura, só CLI simulada", () => {
  let root: string;
  beforeEach(() => {
    vi.stubEnv("CI", "0");
    vi.stubEnv("GITHUB_ACTIONS", "false");
    root = mkdtempSync(join(tmpdir(), "eval-rota-"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  function setup(doctor = {}, status = {}) {
    const cwd = join(root, "work");
    const cliPath = join(root, "fake.cjs");
    const profile = "ensaio";
    const env = {
      HOME: join(root, "home"),
      LOHRA_HOME: join(root, "eval"),
      CODEX_HOME: join(root, "codex"),
    };
    const home = join(env.LOHRA_HOME, "profiles", profile);
    for (const dir of [cwd, home, env.HOME, env.CODEX_HOME]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(env.CODEX_HOME, "config.toml"), 'model = "simulado"');
    const environment = {
      active_profile: profile,
      base: env.LOHRA_HOME,
      home,
      codex_home: env.CODEX_HOME,
      auth_route: "subscription",
      subscription_active: true,
      auth_preference: "auto",
      chat_default_provider: "openai-codex",
      has_api_key: false,
      usable: true,
      env_file_present: false,
      lohra_oauth_present: false,
      codex_auth_present: true,
      ...doctor,
    };
    const login = {
      mode: "subscription",
      preference: "auto",
      active: true,
      acknowledged_tos_risk: true,
      codex_login_found: true,
      own_login: false,
      codex_token_expired: false,
      account_id: "privado",
      ...status,
    };
    writeFileSync(
      cliPath,
      [
        "const args=process.argv.slice(2);",
        'if (process.env.OPENAI_API_KEY || args.includes("--provider") || args.at(-1)!=="ensaio") process.exit(2);',
        "const result=" + JSON.stringify({ doctor: { environment, ok: true }, auth: login }) + ";",
        "if (!result[args[0]]) process.exit(3);",
        "console.log(JSON.stringify(result[args[0]]));",
      ].join("\n"),
    );
    return { cwd, cliPath, profile, env, model: "simulado" };
  }
  it("usa o mesmo ambiente sem chave, não exporta dados de login e fixa o modelo", () => {
    vi.stubEnv("OPENAI_API_KEY", "nao-herdar");
    const options = setup();
    const checked = preflightSubscription(options);
    expect(checked).toMatchObject({
      env: options.env,
      args: ["chat", "--json", "--no-input", "--profile", "ensaio", "--model", "simulado"],
      evidence: { auth_route: "subscription", model: "simulado", has_api_key: false },
    });
    expect(JSON.stringify(checked)).not.toMatch(/privado|nao-herdar|--provider/);
  });
  it.each([
    [{ auth_route: "api_key" }, {}],
    [{ has_api_key: true }, {}],
    [{ chat_default_provider: "openai" }, {}],
    [{ active_profile: null }, {}],
    [{ usable: false }, {}],
    [{ env_file_present: true }, {}],
    [{}, { own_login: true }],
    [{}, { codex_token_expired: null }],
    [{}, { codex_login_found: false }],
    [{}, { codex_token_expired: true }],
  ])("recusa evidência divergente ou ausente %j %j", (doctor, status) => {
    const options = setup(doctor, status);
    expect(() => preflightSubscription(options)).toThrow();
  });
  it("bloqueia CI, .env, chave explícita, perfil inválido, modelo ausente ou divergente", () => {
    const options = setup();
    expect(() =>
      preflightSubscription({ ...options, env: { ...options.env, OPENAI_API_KEY: "simulada" } }),
    ).toThrow();
    expect(() => preflightSubscription({ ...options, profile: "" })).toThrow();
    expect(() => preflightSubscription({ ...options, model: "outro" })).toThrow(/modelo/);
    vi.stubEnv("GITHUB_ACTIONS", "1");
    expect(() => preflightSubscription(options)).toThrow(/CI/);
    vi.stubEnv("GITHUB_ACTIONS", "0");
    writeFileSync(join(options.env.LOHRA_HOME, ".env"), "");
    expect(() => preflightSubscription(options)).toThrow();
    rmSync(join(options.env.LOHRA_HOME, ".env"));
    rmSync(join(options.env.CODEX_HOME, "config.toml"));
    expect(() => preflightSubscription(options)).toThrow(/modelo/);
  });
});
