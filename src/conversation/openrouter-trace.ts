import { createHash, randomBytes } from "node:crypto";

import { langfuseTurn, type LangfuseTurn } from "./langfuse-mcp.js";
import type { ConversationRuntimeOptions } from "./runtime.js";
import type { ModelRequest } from "./types.js";

export interface OpenRouterTrace {
  readonly session_id: string;
  readonly trace: {
    readonly trace_id: string;
    readonly trace_name: "lohra.turn";
    readonly generation_name: string;
  };
}

/** Allocate once per turn. The transport retries the already serialized request. */
export function openRouterTurn(
  provider: string,
  sessionId: string,
  options: Pick<ConversationRuntimeOptions, "environment" | "openRouterTrace" | "langfuseEnvDir">,
): {
  trace: (iteration: number | "summary") => Pick<ModelRequest, "openRouterTrace">;
  langfuse?: LangfuseTurn | undefined;
} {
  const enabled =
    options.openRouterTrace ?? (options.environment ?? process.env).LOHRA_OPENROUTER_TRACE === "1";
  if (provider !== "openrouter" || !enabled) return { trace: () => ({}) };

  // Gateway clients may supply arbitrary session IDs. Never export them verbatim.
  const session = `lohra-${createHash("sha256").update(sessionId).digest("hex")}`;
  const traceId = randomBytes(16).toString("hex");
  return {
    langfuse: langfuseTurn(options.environment, traceId, session, options.langfuseEnvDir),
    trace: (iteration) => ({
      openRouterTrace: {
        session_id: session,
        trace: {
          trace_id: traceId,
          trace_name: "lohra.turn",
          generation_name:
            iteration === "summary" ? "lohra.summary.1" : `lohra.generation.${String(iteration)}`,
        },
      },
    }),
  };
}
