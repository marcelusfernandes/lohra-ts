import { createHash } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ConversationCancelledError,
  ConversationRuntime,
  type ModelRequest,
  type ToolDispatcher,
} from "../src/conversation/index.js";
import { toolError, toolResult } from "../src/tools/envelope.js";
import type { NormalizedResponse } from "../src/transports/index.js";

const environment = {
  LOHRA_OPENROUTER_TRACE: "1",
  LANGFUSE_BASE_URL: "https://us.cloud.langfuse.com/",
  LANGFUSE_PUBLIC_KEY: "fake-public",
  LANGFUSE_SECRET_KEY: "fake-secret",
};
const localId = "private-session@example.invalid";
const success = toolResult(undefined, { content: "private-result 💡", untrusted: true });
const failure = toolError("private-error", { untrusted: true });

interface Span {
  name: string;
  traceId: string;
  spanId: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  status: { code: number };
  attributes: { key: string; value: { stringValue: string } }[];
}

function attribute(span: Span, key: string) {
  return span.attributes.find((item) => item.key === key)?.value.stringValue;
}

function fixture(
  options: {
    env?: Record<string, string | undefined>;
    provider?: string;
    names?: string[];
    length?: boolean;
    dispatch?: ToolDispatcher["dispatch"];
    signal?: AbortSignal;
  } = {},
) {
  const post = vi.fn<typeof fetch>().mockResolvedValue(new Response(null));
  vi.stubGlobal("fetch", post);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const requests: ModelRequest[] = [];
  const names = options.names ?? ["mcp_demo_read"];
  const dispatch = options.dispatch ?? (() => Promise.resolve({ content: success }));
  const runtime = new ConversationRuntime({
    environment: options.env ?? environment,
    repository: {
      session: () => null,
      createSession: vi.fn(),
      loadMessages: () => [],
      commitTurn: vi.fn(),
      commitUsage: vi.fn(),
      summary: () => null,
    },
    transport: {
      complete(request) {
        requests.push(request);
        const calls = requests.length === 1 ? names : [];
        const response: NormalizedResponse = {
          toolCalls: calls.map((name, i) => ({
            name,
            id: "private-call-" + String(i),
            arguments: '{"key":"private-argument"}',
            providerData: null,
          })),
          finishReason: calls.length ? "tool_calls" : options.length ? "length" : "stop",
          content: calls.length ? null : "private-answer",
          reasoning: null,
          providerData: null,
          usage: null,
        };
        return Promise.resolve(response);
      },
      close: vi.fn(),
    },
    toolDispatcher: { dispatch },
    promptSnapshot: () => "private-system",
    idSource: () => localId,
    clock: () => 1,
  });
  const run = () =>
    runtime.runTurn({
      input: "private-question",
      provider: options.provider ?? "openrouter",
      model: "m",
      cwd: "/private-cwd",
      ...(options.signal ? { signal: options.signal } : {}),
    });
  const spans = () =>
    post.mock.calls.flatMap(([, init]) => {
      if (typeof init?.body !== "string") throw new Error("expected OTLP JSON");
      const payload = JSON.parse(init.body) as {
        resourceSpans: { scopeSpans: { spans: Span[] }[] }[];
      };
      return payload.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
    });
  return { run, post, warn, requests, spans };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Langfuse OTLP for OpenRouter turns", () => {
  it("correlates parallel MCP tools with Broadcast and emits only bounded metadata", async () => {
    const { run, requests, spans, post } = fixture({
      names: ["mcp_demo_read", "terminal", "mcp_demo_read"],
      dispatch: ({ id }) =>
        Promise.resolve({ content: id === "private-call-2" ? failure : success }),
    });
    const result = await run();
    expect(result.toolCalls?.map((call) => call.result)).toEqual([success, success, failure]);
    const trace = requests[0]?.openRouterTrace;
    expect(trace?.trace.trace_id).toMatch(/^[a-f0-9]{32}$/u);
    expect(requests[1]?.openRouterTrace?.trace.trace_id).toBe(trace?.trace.trace_id);
    expect(trace?.session_id).toBe("lohra-" + createHash("sha256").update(localId).digest("hex"));
    const observed = spans();
    expect(observed).toHaveLength(2);
    expect(new Set(observed.map((s) => s.spanId)).size).toBe(2);
    expect(observed.map((s) => s.status.code).sort()).toEqual([1, 2]);
    for (const span of observed) {
      expect(span.traceId).toBe(trace?.trace.trace_id);
      expect(span.spanId).toMatch(/^[a-f0-9]{16}$/u);
      expect(BigInt(span.endTimeUnixNano)).toBeGreaterThan(BigInt(span.startTimeUnixNano));
      expect(attribute(span, "langfuse.session.id")).toBe(trace?.session_id);
      expect(attribute(span, "langfuse.trace.name")).toBe("lohra.turn");
      expect(attribute(span, "langfuse.observation.type")).toBe("tool");
      const failed = span.status.code === 2;
      expect(attribute(span, "langfuse.observation.level")).toBe(failed ? "ERROR" : "DEFAULT");
      expect(attribute(span, "langfuse.observation.metadata.resultBytes")).toBe(
        String(Buffer.byteLength(failed ? failure : success)),
      );
    }
    for (const [url, init] of post.mock.calls) {
      expect(url).toBe("https://us.cloud.langfuse.com/api/public/otel/v1/traces");
      expect(init).toMatchObject({ method: "POST", redirect: "error" });
      const headers = new Headers(init?.headers);
      expect(headers.get("content-type")).toBe("application/json");
      expect(headers.get("authorization")).toBe(
        "Basic " + Buffer.from("fake-public:fake-secret").toString("base64"),
      );
      expect(headers.get("x-langfuse-ingestion-version")).toBe("4");
      expect(init?.body).not.toMatch(/private-|fake-|terminal/u);
    }
  });

  it("records a separate length warning on the same trace without a generation", async () => {
    const { run, requests, spans } = fixture({ length: true, names: [] });
    await run();
    const observed = spans();
    expect(observed).toHaveLength(1);
    for (const span of observed) {
      expect(span.traceId).toBe(requests[0]?.openRouterTrace?.trace.trace_id);
      expect(span.name).toContain("length");
      expect(attribute(span, "langfuse.observation.type")).toBe("event");
      expect(attribute(span, "langfuse.observation.level")).toBe("WARNING");
    }
  });

  it.each([
    { LOHRA_OPENROUTER_TRACE: "true" },
    { LANGFUSE_PUBLIC_KEY: undefined },
    { LANGFUSE_SECRET_KEY: " " },
    { LANGFUSE_BASE_URL: undefined },
    { LANGFUSE_BASE_URL: "http://cloud.langfuse.com" },
    { LANGFUSE_BASE_URL: "https://cloud.langfuse.com.invalid" },
    { LANGFUSE_BASE_URL: "https://attacker@cloud.langfuse.com" },
    { LANGFUSE_BASE_URL: "https://cloud.langfuse.com/redirect" },
    { LANGFUSE_BASE_URL: "bad-url" },
  ])(
    "does not post with missing opt-in, incomplete or unsafe configuration %j",
    async (overrides) => {
      const { run, post, requests } = fixture({
        env: { ...environment, ...overrides },
        length: true,
      });
      await run();
      expect(post).not.toHaveBeenCalled();
      if (!("LOHRA_OPENROUTER_TRACE" in overrides))
        expect(requests[0]?.openRouterTrace).toBeDefined();
    },
  );

  it("skips other providers and ordinary tool calls", async () => {
    const other = fixture({ provider: "openai", length: true });
    await other.run();
    expect(other.post).not.toHaveBeenCalled();
    const ordinary = fixture({ names: ["read_file"] });
    await ordinary.run();
    expect(ordinary.post).not.toHaveBeenCalled();
  });

  it("preserves a thrown dispatch even if the exporter fails and redacts both errors", async () => {
    const error = new Error("private-dispatch");
    const { run, post, warn, spans } = fixture({
      dispatch: () => Promise.reject(error),
      env: {
        ...environment,
        LANGFUSE_BASE_URL: undefined,
        LANGFUSE_HOST: "https://cloud.langfuse.com",
      },
    });
    post.mockRejectedValue(new Error("private-network"));
    await expect(run()).rejects.toBe(error);
    expect(spans()).toMatchObject([{ status: { code: 2 } }]);
    expect(JSON.stringify(spans())).not.toContain("private-");
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/langfuse.*network/iu));
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private-|fake-/u);
  });

  it("reports a failed dispatch on cancellation and preserves the runtime cancellation", async () => {
    const abort = new AbortController();
    const { run, spans } = fixture({
      signal: abort.signal,
      dispatch: () => {
        abort.abort("private-abort");
        return Promise.resolve({ content: success });
      },
    });
    await expect(run()).rejects.toBeInstanceOf(ConversationCancelledError);
    expect(spans()).toMatchObject([{ status: { code: 2 } }]);
    expect(JSON.stringify(spans())).not.toContain("private-");
  });

  it("reports only the HTTP status and preserves the completed turn", async () => {
    const { run, post, warn } = fixture();
    post.mockResolvedValue(new Response("private-body", { status: 401 }));
    await expect(run()).resolves.toMatchObject({ apiCalls: 2 });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/langfuse.*401/iu));
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private-|fake-/u);
  });

  it("bounds the wait and aborts the request even when the transport never settles", async () => {
    vi.useFakeTimers();
    const { run, post, warn } = fixture();
    post.mockImplementation(() => new Promise(() => undefined));
    const result = run();
    await vi.advanceTimersByTimeAsync(3000);
    expect(post.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await expect(result).resolves.toMatchObject({ apiCalls: 2 });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/langfuse.*timeout/iu));
  });
});
