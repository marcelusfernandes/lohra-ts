import { validateHeaderValue } from "node:http";

import { estimateCost } from "../pricing/estimate.js";
import { CODEX_PROVIDER } from "../providers/registry.js";
import { NativeChatHttpPort } from "../transports/client.js";
import { hasPartialBody } from "../transports/errors.js";
import { createResponsesClient } from "../transports/factory.js";
import { ResponsesTransport } from "../transports/responses.js";
import { observeReviewFailureUsage } from "../transports/review-failure-usage.js";
import type { ChatHttpPort, Usage } from "../transports/types.js";
import type { ReviewMeasurement, ReviewReservation } from "./budget-isolated.js";
import { reviewErrorUsage, reviewInstructions, reviewUsage } from "./invoke-wire.js";

export interface ReviewRoute {
  readonly model: string;
}

export interface ReviewCredentials {
  readonly baseUrl: string;
  readonly token: string;
  readonly accountId: string | null;
}

interface RouteClient {
  open(reservation: ReviewReservation, canSend: () => boolean): ReturnType<typeof openClient>;
}

const routes = new WeakMap<ReviewRoute, RouteClient>();

export function createCodexReviewRoute(
  model: string,
  credentials: ReviewCredentials | null,
  createHttp: () => ChatHttpPort = () => new NativeChatHttpPort(),
): ReviewRoute | null {
  if (
    typeof model !== "string" ||
    !/^[A-Za-z0-9._-]{1,100}$/u.test(model) ||
    credentials?.baseUrl !== CODEX_PROVIDER.baseUrl ||
    typeof credentials.token !== "string" ||
    !credentials.token.trim()
  )
    return null;
  const { token, accountId } = credentials;
  try {
    validateHeaderValue("authorization", `Bearer ${token}`);
    if (accountId !== null) validateHeaderValue("ChatGPT-Account-ID", accountId);
  } catch {
    return null;
  }
  const route = Object.freeze({ model });
  routes.set(route, {
    open: (reservation, canSend) =>
      openClient(token, accountId, createHttp(), reservation, canSend),
  });
  return route;
}

export function routeClient(route: ReviewRoute | null): RouteClient | undefined {
  return route ? routes.get(route) : undefined;
}

const transport = new ResponsesTransport();

export function reviewRequest(model: string, content: string) {
  const { input, store, instructions } = transport.buildKwargs({
    model,
    messages: [{ role: "user", content }],
    system: reviewInstructions,
  });
  return { model, input, store, instructions };
}

export function costMicros(model: string, usage: Usage | null): number | null {
  const estimate = estimateCost(usage, { provider: CODEX_PROVIDER.name, model });
  const value = estimate === null ? null : Math.ceil(estimate.usd * 1_000_000);
  return value !== null && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function estimateReview(model: string, requestBytes: number): ReviewMeasurement {
  const usage: Usage = {
    // Margem para instruções internas e uma resposta curta com raciocínio.
    // A rota da assinatura não promete aplicar um teto de saída.
    inputTokens: requestBytes + 1024,
    outputTokens: 4096,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  };
  return { tokens: usage.inputTokens + usage.outputTokens, costMicros: costMicros(model, usage) };
}

function openClient(
  token: string,
  accountId: string | null,
  http: ChatHttpPort,
  reservation: ReviewReservation,
  canSend: () => boolean,
) {
  let sent = false;
  let usage: Usage | null = null;
  let finished: Promise<void> | undefined;
  const cleanups: Promise<boolean>[] = [];
  const client = createResponsesClient(
    { baseUrl: CODEX_PROVIDER.baseUrl, token, accountId, headers: { connection: "close" } },
    {
      http: {
        async post(request) {
          if (sent || !canSend() || !reservation.send()) throw new Error("REVIEW_SEND_DENIED");
          sent = true;
          let done!: () => void;
          finished = new Promise((resolve) => {
            done = resolve;
          });
          const finishMeasurement = observeReviewFailureUsage(request.signal);
          try {
            const result = await http.post(request, (cleanup) => {
              cleanups.push(
                cleanup.then(
                  () => true,
                  () => false,
                ),
              );
            });
            usage =
              result.status >= 200 && result.status < 300
                ? reviewUsage(result.body, false)
                : reviewErrorUsage(result.body);
            return result;
          } catch (error) {
            if (hasPartialBody(error)) usage = reviewUsage(error.partialBody, true);
            throw error;
          } finally {
            const failureUsage = finishMeasurement();
            usage ??= failureUsage;
            done();
          }
        },
        close: () => http.close?.(),
      },
      maxRetries: 0,
      maxResponseBytes: 128 * 1024,
      // A chamada tem prazo absoluto próprio. O segundo relógio do cliente
      // só cobre inatividade e não deve descartar bytes antes do abort.
      timeoutMs: 61_000,
    },
  );

  return {
    client,
    sent: () => sent,
    usage: () => usage,
    async close(): Promise<boolean> {
      // Aguarde a confirmação do pedido físico mesmo se o fechamento do
      // cliente rejeitar. Nenhuma causa do provedor sai desta camada.
      const results = await Promise.allSettled([client.close(), finished]);
      const tracked = await Promise.all(cleanups);
      return results.every((result) => result.status === "fulfilled") && tracked.every(Boolean);
    },
  };
}
