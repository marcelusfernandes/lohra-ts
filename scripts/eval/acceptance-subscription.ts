import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { resolveCodexDefaultModel } from "../../src/auth/codex.js";
import { resolveCodexHome, resolvePaths, validateProfileName } from "../../src/config/paths.js";
import { providerStatuses } from "../../src/doctor/providers.js";
import { parseJsonPreservingNumbers } from "../../src/serialization/json-numbers.js";
import { refuseNetworkInCi } from "./ci-guard.js";

interface SubscriptionOptions {
  readonly cliPath: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly profile: string;
  readonly model: string;
}

// Mesma lista para as sondas e o chat. Nem o ambiente herdado nem o
// .env do operador participam. O CLI lê o login do Codex no local de origem.
const allowed = new Set([
  "HOME",
  "CODEX_HOME",
  "LOHRA_HOME",
  "PATH",
  "TMPDIR",
  "LANG",
  "TZ",
  "NO_COLOR",
  "LOHRA_NO_WIZARD",
  "LOHRA_OLLAMA_CONNECT_URL",
  "npm_config_offline",
  "npm_config_update_notifier",
]);

// No Mac, realpathSync.native também recupera a grafia em disco em volumes
// que ignoram caixa. Confira o local do link e seu destino. Um CLI fora
// da tarefa ainda pode ser trocado por ela se o link estiver na pasta gravável.
function location(path: string, kind: "file" | "dir") {
  if (!isAbsolute(path) || path.split(sep).includes("..")) throw new Error("caminho inválido");
  const real = realpathSync.native(path);
  const info = statSync(real);
  if (
    dirname(real) === real ||
    !(kind === "dir" ? info.isDirectory() : info.isFile() && info.nlink === 1)
  )
    throw new Error("raiz ou tipo inválido");
  return {
    real,
    names: [real, resolve(path), join(realpathSync.native(dirname(path)), basename(path))],
  };
}

type Location = ReturnType<typeof location>;

function overlaps(a: Location, b: Location) {
  return a.names.some((x) =>
    b.names.some((y) => x === y || x.startsWith(join(y, sep)) || y.startsWith(join(x, sep))),
  );
}

// Inclui links quebrados. Uma falha de acesso não equivale a ausência.
function present(path: string) {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

// Uma entrada ainda inexistente em PATH pode aparecer durante a tarefa.
// Resolva o ancestral mais próximo para detectar também aliases dessa pasta.
function safeSearchPath(entry: string, work: Location) {
  if (!isAbsolute(entry) || entry.split(sep).includes("..")) return false;
  let dir = resolve(entry);
  while (dir !== dirname(dir) && !present(dir)) dir = dirname(dir);
  const real = join(realpathSync.native(dir), relative(dir, entry));
  return real !== dirname(real) && !overlaps(work, { real, names: [real, resolve(entry)] });
}

function isolatedPaths({ cliPath, cwd, env, profile }: SubscriptionOptions) {
  const { HOME, LOHRA_HOME, CODEX_HOME, TMPDIR } = env;
  if (!HOME || !LOHRA_HOME || !CODEX_HOME || CODEX_HOME !== resolveCodexHome(process.env))
    return false;
  const work = location(cwd, "dir");
  const cli = location(cliPath, "file");
  const isolated = location(HOME, "dir");
  const codex = location(CODEX_HOME, "dir");
  const base = location(LOHRA_HOME, "dir");
  const home = join(base.real, "profiles", validateProfileName(profile));
  if (
    env.PATH !== undefined &&
    !env.PATH.split(delimiter).every((entry) => safeSearchPath(entry, work))
  )
    return false;
  const operator = resolvePaths({
    HOME: process.env.HOME,
    LOHRA_HOME: process.env.LOHRA_HOME,
  }).base;
  if (present(operator) && overlaps(base, location(resolve(operator), "dir"))) return false;
  const files = [work, cli, codex];
  if (TMPDIR !== undefined) files.push(location(TMPDIR, "dir"));
  // HOME pode ser uma subpasta da base descartável, como no piloto.
  if (
    files.some(
      (file, i) =>
        overlaps(file, base) ||
        overlaps(file, isolated) ||
        files.slice(i + 1).some((other) => overlaps(file, other)),
    )
  )
    return false;
  const profileDir = location(home, "dir");
  if (profileDir.real !== home || overlaps(profileDir, isolated)) return false;
  for (const dir of [base.real, home]) {
    if (present(join(dir, ".env")) || present(join(dir, "oauth.json"))) return false;
    // O piloto herda a preferência por link para o auth.json do operador.
    const auth = join(dir, "auth.json");
    if (present(auth)) {
      const preference = location(auth, "file");
      if (files.some((file) => overlaps(file, preference))) return false;
    }
  }
  for (const name of ["auth.json", "config.toml", "models_cache.json"]) {
    const source = join(codex.real, name);
    if (present(source) && location(source, "file").real !== source) return false;
  }
  return { HOME, LOHRA_HOME, CODEX_HOME, profileAuth: present(join(home, "auth.json")) };
}

function isolatedEnvironment(options: SubscriptionOptions) {
  const { env } = options;
  if (
    Object.entries(env).some(
      ([key, value]) => !allowed.has(key) || typeof value !== "string" || value.includes("\0"),
    )
  )
    throw new Error("eval: variável fora da lista isolada ou inválida");
  let isolated: ReturnType<typeof isolatedPaths>;
  try {
    isolated = isolatedPaths(options);
  } catch {
    // Os erros de fs e de validateProfileName incluem os valores de entrada.
    throw new Error("eval: caminho ou perfil inválido para isolamento");
  }
  if (!isolated) throw new Error("eval: perfil fora do isolamento ou credencial local presente");
  const { HOME, LOHRA_HOME, CODEX_HOME, profileAuth } = isolated;
  const filtered = Object.freeze({
    ...env,
    HOME,
    LOHRA_HOME,
    CODEX_HOME,
    LOHRA_NO_WIZARD: "1",
    NO_COLOR: "1",
    LOHRA_OLLAMA_CONNECT_URL: "http://127.0.0.1:1/api/tags",
  });
  return { env: filtered, profileAuth };
}

function routeChecksPassed(checks: unknown) {
  if (!Array.isArray(checks)) return false;
  const required = new Set(["provider", "subscription", "login", "profile"]);
  const seen = new Set<string>();
  for (const check of checks as unknown[]) {
    if (!check || typeof check !== "object") return false;
    const { name, state } = check as Record<string, unknown>;
    if (typeof name !== "string" || seen.has(name)) return false;
    if (state !== "ok" && (state !== "warn" || required.has(name))) return false;
    seen.add(name);
  }
  return [...required].every((name) => seen.has(name));
}

export function preflightSubscription(options: SubscriptionOptions) {
  refuseNetworkInCi("subscription", process.env);
  const { cwd, profile, model } = options;
  const { env, profileAuth } = isolatedEnvironment(options);
  const cli = resolve(options.cliPath);
  function probe(command: string, option: string) {
    const run = spawnSync(process.execPath, [cli, command, option, "--profile", profile], {
      cwd,
      env,
      encoding: "utf8",
      timeout: 6000,
      maxBuffer: 1024 * 1024,
    });
    if (run.status !== 0 || run.error) throw new Error("eval: falha na sonda " + command);
    let value: unknown;
    try {
      value = parseJsonPreservingNumbers(run.stdout);
    } catch {
      // A mensagem do parser pode trazer um trecho privado da resposta.
      throw new Error("eval: sonda inválida " + command);
    }
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("eval: sonda inválida " + command);
    return value as Record<string, unknown>;
  }
  const report = probe("doctor", "--json");
  const d = report.environment as Record<string, unknown> | undefined;
  if (
    report.ok !== true ||
    report.exit_code !== 0 ||
    !routeChecksPassed(report.checks) ||
    d?.auth_route !== "subscription" ||
    d.subscription_active !== true ||
    d.base_subscription_active !== true ||
    d.subscription_divergence !== false ||
    d.base_auth_preference !== d.auth_preference ||
    d.has_api_key !== false ||
    d.provider_origin !== "none" ||
    d.provider_error !== null ||
    d.detected_provider !== null ||
    !isDeepStrictEqual(d.providers, providerStatuses({})) ||
    d.chat_default_provider !== "openai-codex" ||
    d.usable !== true ||
    d.codex_auth_present !== true ||
    d.lohra_auth_present !== profileAuth ||
    d.lohra_oauth_present !== false ||
    d.lohra_oauth_expires_at !== null ||
    d.env_file !== join(env.LOHRA_HOME, ".env") ||
    d.env_file_present !== false ||
    d.active_profile !== profile ||
    d.base !== env.LOHRA_HOME ||
    d.home !== join(env.LOHRA_HOME, "profiles", profile) ||
    d.codex_home !== env.CODEX_HOME ||
    (d.auth_preference !== "auto" && d.auth_preference !== "subscription")
  ) {
    throw new Error("eval: doctor não confirmou a rota isolada de assinatura");
  }
  const status = probe("auth", "status");
  if (
    status.mode !== "subscription" ||
    status.active !== true ||
    status.preference !== d.auth_preference ||
    status.acknowledged_tos_risk !== true ||
    status.own_login !== false ||
    status.own_login_expired !== null ||
    status.codex_login_found !== true ||
    status.codex_token_expired !== false
  ) {
    throw new Error("eval: login do Codex ausente, expirado ou inconclusivo");
  }
  // O doctor só informa se existe um padrão. Com o ambiente filtrado, chat
  // escolhe o mesmo resolvedor local. Fixa o valor também no argv da tarefa.
  if (
    !/^[a-z0-9][a-z0-9._:-]*$/iu.test(model) ||
    resolveCodexDefaultModel(env.CODEX_HOME) !== model
  ) {
    throw new Error("eval: modelo ausente ou divergente do plano");
  }
  const evidence = Object.freeze({
    checkedAt: Date.now(),
    profile,
    model,
    auth_route: d.auth_route,
    chat_default_provider: d.chat_default_provider,
    has_api_key: d.has_api_key,
    codex_token_expired: status.codex_token_expired,
  } as const);
  return {
    env,
    args: Object.freeze(["chat", "--json", "--no-input", "--profile", profile, "--model", model]),
    evidence,
  };
}
export type PreflightEvidence = ReturnType<typeof preflightSubscription>["evidence"];
