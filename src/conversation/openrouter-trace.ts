import { AsyncLocalStorage } from "node:async_hooks";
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

interface RootTurn {
  readonly session: string;
  readonly traceId: string;
}

// Only a tool's async descendants (including detached workflows) inherit this
// decision. null is an explicit opt-out, distinct from a standalone runner.
const toolRoot = new AsyncLocalStorage<RootTurn | null>();

function scope(root: RootTurn | null) {
  return <T>(dispatch: () => T) => toolRoot.run(root, dispatch);
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

/** Allocate once per turn. The transport retries the already serialized request. */
export function openRouterTurn(
  provider: string,
  sessionId: string,
  options: Pick<
    ConversationRuntimeOptions,
    "environment" | "openRouterTrace" | "langfuseEnvDir" | "childTraceNode"
  >,
): {
  trace: (iteration: number | "summary") => Pick<ModelRequest, "openRouterTrace">;
  langfuse?: LangfuseTurn | undefined;
  inTool: <T>(dispatch: () => T) => T;
} {
  const node = options.childTraceNode;
  const parent = node === undefined ? undefined : toolRoot.getStore();
  const enabled =
    parent === undefined
      ? (options.openRouterTrace ??
        (options.environment ?? process.env).LOHRA_OPENROUTER_TRACE === "1")
      : parent !== null;
  const disabled = { trace: () => ({}), inTool: scope(null) };
  if (!enabled) return disabled;

  try {
    // Never export gateway session IDs, workflow paths or tool inputs verbatim.
    const root = parent ?? {
      session: `lohra-${digest(sessionId)}`,
      traceId: randomBytes(16).toString("hex"),
    };
    const inTool = scope(root);
    if (provider !== "openrouter") return { trace: () => ({}), inTool };

    // Respawns reuse their logical node but each child run (including steer)
    // gets its own attempt. Model iterations within it share the prefix.
    const prefix =
      parent && node
        ? `lohra.${node.reviewer ? "reviewer" : "child"}.${digest(node.key).slice(0, 16)}.${randomBytes(8).toString("hex")}`
        : "lohra";
    return {
      inTool,
      langfuse: langfuseTurn(
        options.environment,
        root.traceId,
        root.session,
        options.langfuseEnvDir,
      ),
      trace: (iteration) => ({
        openRouterTrace: {
          session_id: root.session,
          trace: {
            trace_id: root.traceId,
            trace_name: "lohra.turn",
            generation_name:
              iteration === "summary"
                ? `${prefix}.summary.1`
                : `${prefix}.generation.${String(iteration)}`,
          },
        },
      }),
    };
  } catch {
    console.warn("OpenRouter trace: correlation unavailable");
    return disabled;
  }
}
