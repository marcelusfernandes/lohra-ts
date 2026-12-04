import { randomBytes } from "node:crypto";

import type { ToolDispatcher } from "./types.js";

const ORIGINS = new Set([
  "https://cloud.langfuse.com",
  "https://us.cloud.langfuse.com",
  "https://jp.cloud.langfuse.com",
  "https://hipaa.cloud.langfuse.com",
]);
const BATCH_SIZE = 32;
const TIMEOUT_MS = 1500;

type Dispatch = () => ReturnType<ToolDispatcher["dispatch"]>;
type Level = "DEFAULT" | "ERROR" | "WARNING";

export interface LangfuseTurn {
  tool(signal: AbortSignal, dispatch: Dispatch): ReturnType<Dispatch>;
  lengthWarning(): Promise<void>;
  close(): Promise<void>;
}

function attribute(key: string, stringValue: string) {
  return { key, value: { stringValue } };
}

function timestamp() {
  return BigInt(Date.now()) * 1_000_000n;
}

function observation(
  traceId: string,
  session: string,
  start: bigint,
  duration: bigint,
  level: Level,
  bytes?: number,
) {
  const warning = level === "WARNING";
  return {
    name: warning ? "lohra.finish.length" : "lohra.mcp",
    traceId,
    spanId: randomBytes(8).toString("hex"),
    kind: 1,
    startTimeUnixNano: start.toString(),
    endTimeUnixNano: (start + duration).toString(),
    status: { code: warning ? 0 : level === "ERROR" ? 2 : 1 },
    attributes: [
      attribute("langfuse.trace.name", "lohra.turn"),
      attribute("langfuse.session.id", session),
      attribute("langfuse.observation.type", warning ? "event" : "tool"),
      attribute("langfuse.observation.level", level),
      ...(bytes === undefined
        ? []
        : [attribute("langfuse.observation.metadata.resultBytes", String(bytes))]),
    ],
  };
}

type Span = ReturnType<typeof observation>;

async function send(origin: string, authorization: string, spans: Span[]): Promise<void> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        resolve(null);
        controller.abort();
      }, TIMEOUT_MS);
    });
    const response = await Promise.race([
      deadline,
      fetch(origin + "/api/public/otel/v1/traces", {
        method: "POST",
        redirect: "error",
        signal: controller.signal,
        headers: {
          authorization,
          "content-type": "application/json",
          "x-langfuse-ingestion-version": "4",
        },
        body: JSON.stringify({
          resourceSpans: [
            {
              resource: { attributes: [attribute("service.name", "lohra-ts")] },
              scopeSpans: [{ scope: { name: "lohra.conversation" }, spans }],
            },
          ],
        }),
      }),
    ]);
    if (!response) {
      console.warn("Langfuse OTLP: timeout");
    } else {
      if (!response.ok) console.warn("Langfuse OTLP: HTTP " + String(response.status));
      // Never read or log a response body, even on authentication errors.
      await Promise.race([deadline, response.body?.cancel()]);
    }
  } catch {
    console.warn("Langfuse OTLP: network error");
  } finally {
    clearTimeout(timer);
  }
}

export function langfuseTurn(
  env: Readonly<Record<string, string | undefined>> | undefined,
  traceId: string,
  session: string,
): LangfuseTurn | undefined {
  if (env?.LOHRA_OPENROUTER_TRACE !== "1") return undefined;
  const publicKey = env.LANGFUSE_PUBLIC_KEY?.trim();
  const secretKey = env.LANGFUSE_SECRET_KEY?.trim();
  const origin = (env.LANGFUSE_BASE_URL ?? env.LANGFUSE_HOST)?.trim().replace(/\/$/u, "");
  if (!publicKey || !secretKey || !origin) return undefined;
  if (!ORIGINS.has(origin)) {
    console.warn("Langfuse OTLP: invalid cloud origin");
    return undefined;
  }

  const authorization = "Basic " + Buffer.from(publicKey + ":" + secretKey).toString("base64");
  const pending: Span[] = [];
  let closed = false;
  const flush = async () => {
    if (pending.length) await send(origin, authorization, pending.splice(0));
  };
  async function record(span: Span) {
    pending.push(span);
    // A sibling may still settle after runBounded rejected on another tool.
    if (closed || pending.length >= BATCH_SIZE) await flush();
  }

  return {
    async tool(signal, dispatch) {
      const start = timestamp();
      const before = process.hrtime.bigint();
      let returned = false;
      let content: unknown;
      try {
        const result = await dispatch();
        content = result.content;
        returned = true;
        return result;
      } finally {
        const elapsed = process.hrtime.bigint() - before;
        // The MCP registry serializes toolError with "error" first. Inspect
        // only the prefix so a large untrusted result isn't parsed a second time.
        const text = typeof content === "string" ? content : undefined;
        const failed = !returned || signal.aborted || text?.startsWith('{"error":');
        await record(
          observation(
            traceId,
            session,
            start,
            elapsed,
            failed ? "ERROR" : "DEFAULT",
            text === undefined ? undefined : Buffer.byteLength(text),
          ),
        );
      }
    },
    lengthWarning: () => record(observation(traceId, session, timestamp(), 0n, "WARNING")),
    async close() {
      closed = true;
      await flush();
    },
  };
}
