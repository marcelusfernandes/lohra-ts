import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { preflightSubscription } from "../scripts/eval/acceptance-subscription.js";
import { providerStatuses } from "../src/doctor/providers.js";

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
  function setup(doctor = {}, status = {}, payload = {}) {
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
      base_subscription_active: true,
      subscription_divergence: false,
      auth_preference: "auto",
      base_auth_preference: "auto",
      chat_default_provider: "openai-codex",
      has_api_key: false,
      detected_provider: null,
      provider_origin: "none",
      provider_error: null,
      providers: providerStatuses({}),
      usable: true,
      env_file: join(env.LOHRA_HOME, ".env"),
      env_file_present: false,
      lohra_auth_present: false,
      lohra_oauth_present: false,
      lohra_oauth_expires_at: null,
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
    const checks = ["provider", "subscription", "login", "profile"].map((name) => ({
      name,
      state: "ok",
    }));
    const report = { environment, ok: true, exit_code: 0, checks, ...payload };
    writeFileSync(
      cliPath,
      [
        "const args=process.argv.slice(2);",
        'require("node:fs").appendFileSync(' +
          JSON.stringify(join(root, "sondas")) +
          ',args[0]+"\\n");',
        'if (process.env.OPENAI_API_KEY || process.env.LOHRA_PROVIDER || process.env.LOHRA_MODEL || args.includes("--provider")) process.exit(2);',
        'if (!["doctor --json --profile ensaio", "auth status --profile ensaio"].includes(args.join(" "))) process.exit(2);',
        "const result=" + JSON.stringify({ doctor: report, auth: login }) + ";",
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
    expect(readFileSync(join(root, "sondas"), "utf8")).toBe("doctor\nauth\n");
  });
  it("aceita HOME descartável dentro da base e a preferência original por link externo", () => {
    const options = setup(
      { auth_preference: "subscription", base_auth_preference: "subscription" },
      { preference: "subscription" },
    );
    options.env.HOME = join(options.env.LOHRA_HOME, "home");
    mkdirSync(options.env.HOME);
    const preference = join(root, "preferencia.json");
    writeFileSync(preference, "{}");
    symlinkSync(preference, join(options.env.LOHRA_HOME, "auth.json"));
    const env = { ...options.env, PATH: "/usr/bin:/bin", TMPDIR: join(root, "tmp") };
    mkdirSync(env.TMPDIR);
    expect(preflightSubscription({ ...options, env }).evidence.auth_route).toBe("subscription");
  });
  it.each([
    [{ auth_route: "api_key" }, {}],
    [{ has_api_key: true }, {}],
    [{ has_api_key: undefined }, {}],
    [{ subscription_active: false }, {}],
    [{ subscription_active: undefined }, {}],
    [{ subscription_active: "true" }, {}],
    [{ subscription_divergence: true, base_subscription_active: false }, {}],
    [{ subscription_divergence: true }, {}],
    [{ subscription_divergence: undefined }, {}],
    [{ subscription_divergence: "false" }, {}],
    [{ base_subscription_active: false }, {}],
    [{ base_subscription_active: undefined }, {}],
    [{ base_subscription_active: 1 }, {}],
    [{ base_auth_preference: "api_key" }, {}],
    [{ base_auth_preference: "subscription" }, {}],
    [{ base_auth_preference: undefined }, {}],
    [{ base_auth_preference: false }, {}],
    [{ auth_preference: undefined }, {}],
    [{ auth_preference: ["auto"] }, {}],
    [{ auth_preference: "api_key" }, {}],
    [{ detected_provider: "openai" }, {}],
    [{ provider_origin: "api-key" }, {}],
    [{ provider_error: "indefinido" }, {}],
    [{ providers: providerStatuses({ OPENAI_API_KEY: "simulada" }) }, {}],
    [{ providers: providerStatuses({}).slice(1) }, {}],
    [{ providers: [] }, {}],
    [{ codex_auth_present: false }, {}],
    [{ lohra_oauth_present: true }, {}],
    [{ lohra_auth_present: true }, {}],
    [{ lohra_auth_present: undefined }, {}],
    [{ lohra_oauth_expires_at: 123 }, {}],
    [{ codex_home: "outro" }, {}],
    [{ home: "outro" }, {}],
    [{ chat_default_provider: "openai" }, {}],
    [{ active_profile: null }, {}],
    [{ usable: false }, {}],
    [{ env_file_present: true }, {}],
    [{ env_file: "outro" }, {}],
    [{}, { own_login: true }],
    [{}, { own_login_expired: false }],
    [{}, { acknowledged_tos_risk: false }],
    [{}, { preference: "api_key" }],
    [{}, { mode: "api_key" }],
    [{}, { active: false }],
    [{}, { codex_token_expired: null }],
    [{}, { codex_login_found: false }],
    [{}, { codex_token_expired: true }],
  ])("recusa evidência divergente ou ausente %# %j %j", (doctor, status) => {
    const options = setup(doctor, status);
    const reason = Object.keys(status).length > 0 ? /login do Codex/ : /doctor não confirmou/;
    expect(() => preflightSubscription(options)).toThrow(reason);
    if (Object.keys(status).length === 0)
      expect(readFileSync(join(root, "sondas"), "utf8")).toBe("doctor\n");
  });
  it.each([
    { exit_code: 2 },
    { checks: undefined },
    { checks: [{ name: "profile", state: "warn" }] },
    {
      checks: ["provider", "subscription", "login", "profile"].map((name) => ({
        name,
        state: name === "profile" ? "warn" : "ok",
      })),
    },
  ])("interrompe no doctor com ok mas evidência incompleta ou contraditória %j", (payload) => {
    const options = setup({}, {}, payload);
    expect(() => preflightSubscription(options)).toThrow(/doctor não confirmou/);
    expect(readFileSync(join(root, "sondas"), "utf8")).toBe("doctor\n");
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
  it.each(["cwd", "cliPath", "HOME", "LOHRA_HOME", "CODEX_HOME", "TMPDIR", "PATH"])(
    "recusa a raiz em %s antes da primeira sonda, mesmo por link",
    (key) => {
      const options = setup();
      const link = join(root, "raiz");
      symlinkSync("/", link);
      for (const path of ["/", link]) {
        if (key === "CODEX_HOME") vi.stubEnv("CODEX_HOME", path);
        const candidate =
          key === "cwd" || key === "cliPath"
            ? { ...options, [key]: path }
            : { ...options, env: { ...options.env, [key]: path } };
        expect(() => preflightSubscription(candidate)).toThrow(/isolamento/);
        expect(existsSync(join(root, "sondas"))).toBe(false);
      }
    },
  );
  it("recusa PATH que consulta o diretório da tarefa ou um link para ele", () => {
    const options = setup();
    const alias = join(root, "link");
    symlinkSync(options.cwd, alias);
    for (const PATH of [".", "/usr/bin:", alias, options.cwd, join(options.cwd, "futuro")]) {
      expect(() => preflightSubscription({ ...options, env: { ...options.env, PATH } })).toThrow(
        /isolamento/,
      );
    }
    expect(existsSync(join(root, "sondas"))).toBe(false);
  });
  it("não aceita um programa também gravável por hard link dentro da tarefa", () => {
    const options = setup();
    linkSync(options.cliPath, join(options.cwd, "cli.cjs"));
    expect(() => preflightSubscription(options)).toThrow(/isolamento/);
    expect(existsSync(join(root, "sondas"))).toBe(false);
  });
  it("mantém HOME separado do perfil e o estado fora da base do operador", () => {
    const options = setup();
    const { env, profile } = options;
    const HOME = join(env.LOHRA_HOME, "profiles", profile);
    expect(() => preflightSubscription({ ...options, env: { ...env, HOME } })).toThrow(
      /isolamento/,
    );
    vi.stubEnv("LOHRA_HOME", env.LOHRA_HOME);
    expect(() => preflightSubscription(options)).toThrow(/isolamento/);
    expect(existsSync(join(root, "sondas"))).toBe(false);
  });
  it("recusa aliases da tarefa, do CLI e do perfil e caminhos relativos", () => {
    const options = setup();
    const { cwd, cliPath, env } = options;
    const alias = join(root, "link");
    symlinkSync(env.CODEX_HOME, alias);
    const program = join(env.CODEX_HOME, "outro.cjs");
    symlinkSync(cliPath, program);
    const link = join(cwd, "programa");
    symlinkSync(root, link);
    for (const candidate of [
      { ...options, cwd: alias },
      { ...options, cliPath: program },
      { ...options, cliPath: join(link, "fake.cjs") },
      { ...options, cwd: relative(process.cwd(), cwd) },
      { ...options, cliPath: relative(process.cwd(), cliPath) },
      { ...options, env: { ...env, TMPDIR: cwd } },
    ])
      expect(() => preflightSubscription(candidate)).toThrow(/isolamento/);
    const home = join(env.LOHRA_HOME, "profiles", options.profile);
    rmSync(home, { recursive: true });
    symlinkSync(cwd, home);
    expect(() => preflightSubscription(options)).toThrow(/isolamento/);
    expect(existsSync(join(root, "sondas"))).toBe(false);
  });
  it.each(["base", "perfil", "codex"])(
    "não lê autenticação redirecionada para a tarefa (%s)",
    (which) => {
      const options = setup();
      const { env, cwd, profile } = options;
      const target = join(cwd, "auth.json");
      writeFileSync(target, "{}");
      const dir =
        which === "base"
          ? env.LOHRA_HOME
          : which === "perfil"
            ? join(env.LOHRA_HOME, "profiles", profile)
            : env.CODEX_HOME;
      symlinkSync(target, join(dir, "auth.json"));
      expect(() => preflightSubscription(options)).toThrow(/isolamento/);
      expect(existsSync(join(root, "sondas"))).toBe(false);
    },
  );
  it("recusa link de OAuth e .env quebrado antes de chamar o CLI", () => {
    const options = setup();
    const { env, profile } = options;
    for (const path of [
      join(env.LOHRA_HOME, "profiles", profile, "oauth.json"),
      join(env.LOHRA_HOME, ".env"),
    ]) {
      symlinkSync(join(root, "ausente"), path);
      expect(() => preflightSubscription(options)).toThrow(/isolamento/);
      rmSync(path);
    }
    expect(existsSync(join(root, "sondas"))).toBe(false);
  });
  it("impede que a tarefa determine o modelo por um link no Codex", () => {
    const options = setup();
    const config = join(options.env.CODEX_HOME, "config.toml");
    const target = join(options.cwd, "config.toml");
    writeFileSync(target, 'model = "simulado"');
    rmSync(config);
    symlinkSync(target, config);
    expect(() => preflightSubscription(options)).toThrow(/isolamento/);
    expect(existsSync(join(root, "sondas"))).toBe(false);
  });
  it("não revela valores privados nos erros de diretório ou perfil", () => {
    const options = setup();
    for (const changes of [
      { cwd: join(root, "privado") },
      { profile: "privado/" },
      { env: { ...options.env, LANG: "privado\0" } },
    ])
      expect(() => preflightSubscription({ ...options, ...changes })).toThrow(
        /^eval: (?!.*privado)/,
      );
    expect(existsSync(join(root, "sondas"))).toBe(false);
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
