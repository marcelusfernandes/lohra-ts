import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";

import { resolveCodexDefaultModel } from "../../src/auth/codex.js";
import { validateProfileName } from "../../src/config/paths.js";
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
function isolatedEnvironment({ cwd, env, profile }: SubscriptionOptions) {
  if (Object.keys(env).some((key) => !allowed.has(key)))
    throw new Error("eval: variável fora da lista isolada");
  const { HOME, LOHRA_HOME, CODEX_HOME } = env;
  if (!HOME || !LOHRA_HOME || !CODEX_HOME || ![HOME, LOHRA_HOME, CODEX_HOME].every(isAbsolute))
    throw new Error("eval: diretórios isolados obrigatórios");
  const work = realpathSync(cwd);
  const base = realpathSync(LOHRA_HOME);
  const home = join(base, "profiles", validateProfileName(profile));
  if (
    realpathSync(home) !== home ||
    [base, realpathSync(HOME), realpathSync(CODEX_HOME)].some(
      (dir) => dir === work || dir.startsWith(work + sep),
    ) ||
    existsSync(join(base, ".env"))
  ) {
    throw new Error("eval: perfil fora do isolamento ou .env presente");
  }
  return Object.freeze({
    ...env,
    HOME,
    LOHRA_HOME,
    CODEX_HOME,
    LOHRA_NO_WIZARD: "1",
    NO_COLOR: "1",
    LOHRA_OLLAMA_CONNECT_URL: "http://127.0.0.1:1/api/tags",
  });
}

export function preflightSubscription(options: SubscriptionOptions) {
  refuseNetworkInCi("subscription", process.env);
  const { cwd, profile, model } = options;
  const env = isolatedEnvironment(options);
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
    const value = parseJsonPreservingNumbers(run.stdout);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("eval: sonda inválida " + command);
    return value as Record<string, unknown>;
  }
  const report = probe("doctor", "--json");
  const d = report.environment as Record<string, unknown> | undefined;
  if (
    report.ok !== true ||
    d?.auth_route !== "subscription" ||
    d.subscription_active !== true ||
    d.has_api_key !== false ||
    d.chat_default_provider !== "openai-codex" ||
    d.usable !== true ||
    d.codex_auth_present !== true ||
    d.lohra_oauth_present !== false ||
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
    args: ["chat", "--json", "--no-input", "--profile", profile, "--model", model],
    evidence,
  };
}
export type PreflightEvidence = ReturnType<typeof preflightSubscription>["evidence"];
