import { accessSync, constants, statSync } from "node:fs";
import { get } from "node:http";
import { delimiter, join } from "node:path";

import { resolveCodexHome, resolveUserHome, type LohraPaths } from "../config/paths.js";
import { readConfig, readTokens } from "../auth/store.js";
import { resolveAuthRoute, subscriptionActive } from "../auth/credentials.js";
import { codexModelRemedy, readCodexTokens } from "../auth/codex.js";
import { jsonFloat } from "../serialization/json-numbers.js";
import { detectChatProvider } from "../commands/provider-detectado.js";
import { CODEX_PROVIDER } from "../providers/index.js";
import { VERSION } from "../version.js";
import type { DoctorEnvironment, OllamaStatus } from "./model.js";
import { detectConfiguredProvider, providerStatuses } from "./providers.js";

const ollamaUrl = "http://localhost:11434/api/tags";

function isTty(value: unknown): boolean {
  return value === true;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function executable(name: string, environment: Readonly<Record<string, string>>): string | null {
  for (const directory of (environment.PATH ?? "").split(delimiter)) {
    if (directory.length === 0) continue;
    const path = join(directory, name);
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // Continue through the declared PATH.
    }
  }
  return null;
}

export function buildEnvironment(
  environment: Readonly<Record<string, string>>,
  paths: LohraPaths,
  ollama: OllamaStatus = {
    alive: false,
    detail: "ConnectError",
    models: [],
    url: ollamaUrl,
  },
): DoctorEnvironment {
  const providers = providerStatuses(environment);
  // Issue #604: extraído para `detectConfiguredProvider` (`./providers.js`)
  // -- `src/commands/provider-detectado.ts` reusa a mesma função para o
  // provedor que `chat`/`dashboard` usam quando `--provider` está ausente.
  const { provider: detected, error: providerError } = detectConfiguredProvider(environment);
  const providerOrigin: "none" | "api-key" | "env-var" =
    detected === null ? "none" : (environment.LOHRA_PROVIDER ?? "").trim() ? "env-var" : "api-key";
  const userHome = resolveUserHome(environment);
  const codexHome = resolveCodexHome(environment);
  const config = readConfig(paths.home);
  const baseConfig = readConfig(paths.base);
  const own = readTokens(paths.home);
  const codex = readCodexTokens(codexHome);
  const active = subscriptionActive(paths.home);
  const baseActive = subscriptionActive(paths.base);
  const route = resolveAuthRoute(paths.home);
  // Issue #633: mirrors `chat.ts`'s own branching on this same `route`
  // (`chat.ts:157-163,184,230`) instead of calling `detectChatProvider`
  // unconditionally (the #631 bug this issue fixes) -- see the three cases
  // documented on `chat_default_provider` in `./model.ts`.
  const chatDefaultProvider = route.error
    ? null
    : route.mode === "subscription"
      ? CODEX_PROVIDER.name
      : detectChatProvider(environment).provider;
  const harnesses = [
    { name: "claude", home: join(userHome, ".claude") },
    { name: "codex", home: codexHome },
  ].map(({ name, home }) => {
    const path = executable(name, environment);
    return {
      name,
      path,
      home,
      home_present: isDirectory(home),
      installed: path !== null,
    };
  });
  const hasApiKey = providers.some((provider) => provider.configured);
  const available = {
    active_profile: paths.profile,
    auth_preference: config?.preference ?? "auto",
    auth_route: route.error ? "unusable" : route.mode,
    base: paths.base,
    base_auth_preference: baseConfig?.preference ?? "auto",
    base_subscription_active: baseActive,
    chat_default_provider: chatDefaultProvider,
    codex_auth_present: isFile(join(codexHome, "auth.json")),
    codex_home: codexHome,
    detected_provider: detected,
    env_file: paths.envFile,
    env_file_present: isFile(paths.envFile),
    harnesses,
    has_api_key: hasApiKey,
    home: paths.home,
    interactive: isTty(process.stdin.isTTY) && isTty(process.stderr.isTTY),
    lohra_auth_present: isFile(join(paths.home, "auth.json")),
    lohra_oauth_expires_at: own === null ? null : jsonFloat(own.expiresAt),
    lohra_oauth_present: own !== null,
    ollama,
    os_name: process.platform === "win32" ? "nt" : "posix",
    platform: process.platform,
    provider_error: providerError,
    provider_origin: providerOrigin,
    providers,
    stderr_tty: isTty(process.stderr.isTTY),
    stdin_tty: isTty(process.stdin.isTTY),
    subscription_active: active,
    subscription_divergence: paths.profile !== null && baseActive !== active,
    usable:
      hasApiKey ||
      ollama.alive ||
      (route.mode === "subscription" && (own !== null || codex !== null)),
  };
  // A assinatura tem precedência sobre as chaves e o Ollama (#633). Nenhum
  // deles supre um modelo ausente nessa rota. Sem login, essa é a primeira lacuna.
  const remedy =
    chatDefaultProvider === CODEX_PROVIDER.name && (own !== null || codex !== null)
      ? codexModelRemedy(codexHome, environment)
      : null;
  const snapshot = remedy === null ? available : { ...available, usable: false };
  Object.defineProperty(snapshot, "codexModelRemedy", { value: remedy });
  Object.defineProperty(snapshot, "timezone", {
    value: environment.TZ ?? "UTC",
    enumerable: false,
  });
  return snapshot as unknown as DoctorEnvironment;
}

export async function probeOllamaDown(): Promise<OllamaStatus> {
  const targetUrl =
    process.env.LOHRA_OLLAMA_CONNECT_URL ?? process.env.LOHRA_OLLAMA_URL ?? ollamaUrl;
  const reportedUrl = process.env.LOHRA_OLLAMA_URL ?? ollamaUrl;
  return await new Promise<OllamaStatus>((resolve) => {
    const request = get(
      targetUrl,
      { headers: { accept: "*/*", "user-agent": `lohra-ts/${VERSION}` }, timeout: 500 },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const status = response.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            resolve({
              alive: false,
              detail: `HTTP ${String(status)}`,
              models: [],
              url: reportedUrl,
            });
            return;
          }
          try {
            const payload: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            const values =
              typeof payload === "object" && payload !== null && "models" in payload
                ? (payload as { readonly models?: unknown }).models
                : undefined;
            const models = Array.isArray(values)
              ? values.flatMap((entry: unknown) => {
                  if (typeof entry !== "object" || entry === null || !("name" in entry)) return [];
                  const name = (entry as { readonly name?: unknown }).name;
                  return typeof name === "string" ? [name] : [];
                })
              : [];
            resolve({ alive: true, detail: "", models, url: reportedUrl });
          } catch {
            resolve({ alive: false, detail: "invalid JSON", models: [], url: reportedUrl });
          }
        });
      },
    );
    request.once("timeout", () => request.destroy());
    request.once("error", () => {
      resolve({ alive: false, detail: "ConnectError", models: [], url: reportedUrl });
    });
  });
}
