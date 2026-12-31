import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
    vi.stubEnv("CODEX_HOME", env.CODEX_HOME);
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
      detected_provider: null,
      provider_origin: "none",
      provider_error: null,
      providers: [{ configured: false, present_vars: [] }],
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
      own_login_expired: null,
      codex_token_expired: false,
      account_id: "privado",
      ...status,
    };
    writeFileSync(
      cliPath,
      [
        "const args=process.argv.slice(2);",
        'if (process.env.OPENAI_API_KEY || process.env.LOHRA_PROVIDER || process.env.LOHRA_MODEL || args.includes("--provider")) process.exit(2);',
        'if (!["doctor --json --profile ensaio", "auth status --profile ensaio"].includes(args.join(" "))) process.exit(2);',
        "const result=" + JSON.stringify({ doctor: { environment, ok: true }, auth: login }) + ";",
        "if (!result[args[0]]) process.exit(3);",
        "console.log(JSON.stringify(result[args[0]]));",
      ].join("\n"),
    );
    return { cwd, cliPath, profile, env, model: "simulado" };
  }
  it("usa o mesmo ambiente sem chave, não exporta dados de login e fixa o modelo", () => {
    vi.stubEnv("OPENAI_API_KEY", "nao-herdar");
    vi.stubEnv("LOHRA_PROVIDER", "openai");
    vi.stubEnv("LOHRA_MODEL", "outro");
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
    [{ has_api_key: undefined }, {}],
    [{ subscription_active: false }, {}],
    [{ auth_preference: "api_key" }, {}],
    [{ detected_provider: "openai" }, {}],
    [{ provider_origin: "api-key" }, {}],
    [{ provider_error: "indefinido" }, {}],
    [{ providers: [{ configured: true, present_vars: ["OPENAI_API_KEY"] }] }, {}],
    [{ providers: [] }, {}],
    [{ codex_auth_present: false }, {}],
    [{ lohra_oauth_present: true }, {}],
    [{ codex_home: "outro" }, {}],
    [{ home: "outro" }, {}],
    [{ chat_default_provider: "openai" }, {}],
    [{ active_profile: null }, {}],
    [{ usable: false }, {}],
    [{ env_file_present: true }, {}],
    [{}, { own_login: true }],
    [{}, { own_login_expired: false }],
    [{}, { acknowledged_tos_risk: false }],
    [{}, { preference: "api_key" }],
    [{}, { mode: "api_key" }],
    [{}, { active: false }],
    [{}, { codex_token_expired: null }],
    [{}, { codex_login_found: false }],
    [{}, { codex_token_expired: true }],
  ])("recusa evidência divergente ou ausente %j %j", (doctor, status) => {
    const options = setup(doctor, status);
    const reason = Object.keys(status).length > 0 ? /login do Codex/ : /doctor não confirmou/;
    expect(() => preflightSubscription(options)).toThrow(reason);
  });
  it("não aceita resposta malformada nem reproduz no erro o conteúdo da sonda", () => {
    const options = setup();
    writeFileSync(options.cliPath, 'console.log("privado")');
    expect(() => preflightSubscription(options)).toThrow(/^eval: sonda inválida doctor$/);
  });
  it("recusa pasta de trabalho e programa misturados ao estado ou ao login", () => {
    const options = setup();
    const { env, cwd, cliPath } = options;
    for (const parent of [env.HOME, env.CODEX_HOME, env.LOHRA_HOME]) {
      const nested = join(parent, "trabalho");
      mkdirSync(nested);
      expect(() => preflightSubscription({ ...options, cwd: nested })).toThrow(/isolamento/);
    }
    const alias = join(cwd, "cli.cjs");
    symlinkSync(cliPath, alias);
    expect(() => preflightSubscription({ ...options, cliPath: alias })).toThrow(/isolamento/);
    vi.stubEnv("CODEX_HOME", env.HOME);
    expect(() => preflightSubscription(options)).toThrow(/isolamento/);
  });
  it("confere o modelo do perfil ativo e não aceita o de topo por engano", () => {
    const options = setup();
    writeFileSync(
      join(options.env.CODEX_HOME, "config.toml"),
      'model = "outro"\nprofile = "ativo"\n[profiles.ativo]\nmodel = "simulado"',
    );
    expect(preflightSubscription(options)).toMatchObject({ evidence: { model: "simulado" } });
    expect(() => preflightSubscription({ ...options, model: "outro" })).toThrow(/modelo/);
  });
  it("bloqueia CI, .env, chave explícita, perfil inválido, modelo ausente ou divergente", () => {
    const options = setup();
    expect(() =>
      preflightSubscription({ ...options, env: { ...options.env, OPENAI_API_KEY: "simulada" } }),
    ).toThrow();
    expect(() => preflightSubscription({ ...options, profile: "" })).toThrow();
    expect(() => preflightSubscription({ ...options, model: "outro" })).toThrow(/modelo/);
    vi.stubEnv("CI", "1");
    expect(() => preflightSubscription(options)).toThrow(/CI/);
    vi.stubEnv("CI", "0");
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
