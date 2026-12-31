import { randomUUID } from "node:crypto";
import { constants } from "node:os";

import { readCodexTokens } from "./codex.js";
import { RefreshFailedError, SubscriptionError, TokenPersistError } from "./errors.js";
import { isExpired } from "./jwt.js";
import {
  acquireFileLease,
  releaseFileLease,
  waitForFileLease,
  type LeaseProtectionOperations,
} from "./lease.js";
import { defaultOAuthPost, oauthRefreshTokens, type OAuthPost } from "./oauth.js";
import { readConfig, readTokens, tokenPath, writeTokens } from "./store.js";
import { OAuthTokens, SubscriptionCredentials, type AuthRoute } from "./types.js";

// TTL curto (issue #354): a lease só precisa sobreviver ao tempo de um
// round-trip HTTP de refresh. Um TTL curto também limita quanto tempo um
// dono morto (crash entre acquire e o `finally` de release) tranca os
// outros processos fora — o próximo `acquireFileLease` sempre pode tomar
// de volta uma lease vencida.
const REFRESH_LEASE_TTL_SECONDS = 10;

function isExpiringSoon(tokens: OAuthTokens, now: number): boolean {
  return now >= tokens.expiresAt - 300;
}

// Preserve the OS code for callers reading only TokenPersistError.message.
// The CLI reports the original error text once via the cause chain.
function errnoSuffix(error: unknown): string {
  return error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    Object.hasOwn(constants.errno, error.code)
    ? ` (${error.code})`
    : "";
}

/**
 * Faz o refresh de verdade e persiste o resultado. A escrita
 * (`writeTokens`) fica FORA do `try` que envolve o POST (issue #354,
 * achado 2 da PR #352): um refresh bem-sucedido que falha só ao gravar em
 * disco precisa de um erro nomeado próprio (`TokenPersistError`) — não o
 * `RefreshFailedError` de "o login falhou", que diz para rodar
 * `lohra auth login` de novo (inútil aqui: o login funcionou).
 */
async function performRefresh(
  home: string,
  own: OAuthTokens,
  oauthPost: OAuthPost,
): Promise<OAuthTokens> {
  let fresh;
  try {
    fresh = await oauthRefreshTokens(own.refreshToken, oauthPost);
  } catch (error) {
    const latest = readTokens(home);
    if (latest !== null && latest.accessToken !== own.accessToken) return latest;
    throw new RefreshFailedError(
      `could not refresh the login (${error instanceof Error ? error.message : String(error)}) — run \`lohra auth login\` again`,
    );
  }
  const updated = new OAuthTokens(
    fresh.accessToken,
    fresh.refreshToken,
    fresh.accountId ?? own.accountId,
    fresh.expiresAt,
  );
  try {
    writeTokens(home, updated);
  } catch (error) {
    // A protected destination can supply its own recovery instructions.
    // Keep the fallback for bare failures and wrapped filesystem errors.
    const cause = error instanceof Error ? error.cause : undefined;
    // Windows groups a failed creation with any cleanup errors. Its cause
    // identifies the primary failure, even when cleanup also has an errno.
    const primary = cause instanceof AggregateError ? cause.cause : cause;
    const generic =
      cause === undefined ||
      (primary instanceof Error && primary.cause === undefined && errnoSuffix(primary) !== "");
    const hint = generic
      ? " — check permissions/disk space and run `lohra auth login` again if the previous refresh token was already rotated"
      : "";
    const failure = new TokenPersistError(
      `the login refresh succeeded but saving it to ${tokenPath(home)} failed${errnoSuffix(error)}${hint}`,
    );
    failure.cause = error;
    throw failure;
  }
  return updated;
}

/**
 * Coordena a renovação sob uma lease de arquivo (issue #354): quem adquire
 * a lease faz o refresh e grava; quem perde espera a lease sumir (liberada
 * ou expirada) e relê o arquivo, usando o token novo que o dono já
 * escreveu — sem bater no `oauthPost` de novo. Bounded a duas tentativas:
 * se a espera acabar e o token no disco ainda estiver expirando (o dono
 * pode ter morrido antes de escrever), esta chamada tenta adquirir a
 * lease ela mesma, agora livre para tomar a lease órfã de volta.
 *
 * Exportada (issue #356) só para o teste chamá-la direto: `own` é um
 * parâmetro explícito, então um teste pode fabricar um `own` propositalmente
 * atrasado sem precisar de uma corrida de verdade entre dois `resolveCredentials`.
 *
 * Quem ADQUIRE também relê antes de chamar `performRefresh` (issue #356):
 * `own` é o snapshot que o CHAMADOR leu antes até de tentar a lease — se
 * outro processo já tiver renovado e liberado a lease bem a tempo, gravar
 * `own` de novo seria um POST redundante com um `refreshToken`
 * potencialmente já rotacionado. A releitura mora DENTRO do `try`, então o
 * `finally` sempre libera a lease, tenha ela sido usada para um refresh de
 * verdade ou não.
 */
export async function refreshUnderLease(
  home: string,
  own: OAuthTokens,
  now: number,
  oauthPost: OAuthPost,
  protection?: LeaseProtectionOperations,
): Promise<OAuthTokens> {
  const lockPath = `${tokenPath(home)}.lock`;
  const attempts = 2;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const holder = `${String(process.pid)}:${randomUUID()}`;
    let acquired: boolean;
    try {
      acquired = acquireFileLease(
        lockPath,
        holder,
        REFRESH_LEASE_TTL_SECONDS,
        undefined,
        protection,
      );
    } catch (error) {
      // Not "lease held by someone else" (that path returns false, never
      // throws) — a real I/O failure creating the lock file itself, most
      // often the same unwritable-home cause `performRefresh` guards for
      // `writeTokens`. Same named error, so callers don't need to
      // distinguish "couldn't lock" from "couldn't save" — both mean
      // "the refresh worked, disk didn't cooperate".
      const failure = new TokenPersistError(
        `could not create the refresh lease at ${lockPath}${errnoSuffix(error)} — check permissions on ${home}`,
      );
      failure.cause = error;
      throw failure;
    }
    if (acquired) {
      let refreshed: OAuthTokens | null = null;
      let primaryFailure: unknown;
      let failed = false;
      try {
        const underLease = readTokens(home);
        refreshed =
          underLease !== null && !isExpiringSoon(underLease, now)
            ? underLease
            : await performRefresh(home, own, oauthPost);
      } catch (error) {
        primaryFailure = error;
        failed = true;
      }
      let cleanupFailure: unknown;
      let cleanupFailed = false;
      try {
        releaseFileLease(lockPath, holder, protection);
      } catch (error) {
        cleanupFailure = error;
        cleanupFailed = true;
      }
      if (cleanupFailed && failed) {
        if (primaryFailure instanceof Error) {
          const originalCause = primaryFailure.cause;
          primaryFailure.cause =
            originalCause === undefined
              ? cleanupFailure
              : new AggregateError(
                  [originalCause, cleanupFailure],
                  "login refresh cause and lease cleanup failed — check the private destination",
                  { cause: originalCause },
                );
          throw primaryFailure;
        }
        throw new AggregateError(
          [primaryFailure, cleanupFailure],
          "login refresh and lease cleanup failed — check the private destination",
          { cause: primaryFailure },
        );
      }
      if (cleanupFailed) {
        const error = new TokenPersistError(
          `login refreshed, but lease cleanup at ${lockPath} failed — check the private destination`,
        );
        error.cause = cleanupFailure;
        throw error;
      }
      if (failed) throw primaryFailure;
      if (refreshed === null) throw new Error("login refresh completed without a token");
      return refreshed;
    }
    await waitForFileLease(lockPath, {
      maxWaitMs: REFRESH_LEASE_TTL_SECONDS * 1000,
      ttlSeconds: REFRESH_LEASE_TTL_SECONDS,
    });
    const latest = readTokens(home);
    if (latest !== null && !isExpiringSoon(latest, now)) return latest;
  }
  throw new RefreshFailedError(
    "could not refresh the login (lost the renewal lease and the token on disk is still expiring) — run `lohra auth login` again",
  );
}

export const PREFER_KEY_NOTE =
  "note: your OpenAI/Codex subscription is active, but preference=api_key — using your API key (`lohra auth prefer auto` to go back).";
export const PREFER_SUB_ERROR =
  "preference=subscription, but subscription mode is not usable: run `lohra auth enable` to opt in (accepts the ToS risk) and `lohra auth login` to log in (or reuse `codex login`). To fall back to an API key instead, run `lohra auth prefer auto`.";

export function subscriptionActive(home: string): boolean {
  const config = readConfig(home);
  return config?.authMode === "subscription" && config.acknowledgedTosRisk;
}

export function routeFor(preference: string, active: boolean): AuthRoute {
  if (preference === "api_key")
    return active ? { mode: "api_key", note: PREFER_KEY_NOTE } : { mode: "api_key" };
  if (preference === "subscription" && !active) return { mode: "api_key", error: PREFER_SUB_ERROR };
  return { mode: active ? "subscription" : "api_key" };
}

export function resolveAuthRoute(home: string): AuthRoute {
  const config = readConfig(home);
  return routeFor(config?.preference ?? "auto", subscriptionActive(home));
}

export async function resolveCredentials(
  home: string,
  options: {
    readonly now?: number;
    readonly codexHome: string;
    readonly oauthPost?: OAuthPost;
  },
): Promise<SubscriptionCredentials | null> {
  const config = readConfig(home);
  if (config?.authMode !== "subscription") return null;
  if (!config.acknowledgedTosRisk)
    throw new SubscriptionError(
      "subscription mode is set but the ToS risk is not acknowledged — run `lohra auth enable` to confirm (default stays API key)",
    );
  const now = options.now ?? Date.now() / 1000;
  let own = readTokens(home);
  if (own !== null) {
    if (isExpiringSoon(own, now)) {
      // No caller wires a real `oauthPost` in production (issue #351) — the
      // 4 CLI entry points (chat, dashboard, chat-boundary, client-pool) all
      // omit it, so this branch used to throw unconditionally instead of
      // ever refreshing. Defaulting here, once, covers all of them without
      // touching each call site; only tests still override it, to mock the
      // network instead of hitting auth.openai.com.
      const oauthPost = options.oauthPost ?? defaultOAuthPost;
      own = await refreshUnderLease(home, own, now, oauthPost);
    }
    return new SubscriptionCredentials(own.accessToken, own.accountId);
  }
  const codex = readCodexTokens(options.codexHome);
  if (codex === null)
    throw new SubscriptionError(
      "not logged in — run `lohra auth login` (own login, auto-refresh) or `codex login` (reuse), or unset subscription mode to use an API key",
    );
  if (isExpired(codex.accessToken, now))
    throw new SubscriptionError(
      "the Codex token is expired — run any `codex` command to refresh it, run `lohra auth login` for a self-refreshing login, or use an API key",
    );
  return new SubscriptionCredentials(codex.accessToken, codex.accountId);
}
