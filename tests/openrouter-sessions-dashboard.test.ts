import { createHash } from "node:crypto";
import { on } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { runDashboard, type DashboardCommandOptions } from "../src/commands/dashboard.js";
import { applyEnvFile } from "../src/config/env-file.js";
import { NativeChatHttpPort } from "../src/transports/index.js";
import { waitUntilBound } from "./helpers/wait-until-bound.js";

it("threads the opt-in from the Lohra .env through the dashboard WebSocket", async () => {
  const home = mkdtempSync(join(tmpdir(), "lohra-trace-"));
  const envFile = join(home, ".env");
  writeFileSync(envFile, "LOHRA_OPENROUTER_TRACE=1\n");
  const environment = {
    HOME: home,
    LOHRA_HOME: home,
    OPENROUTER_API_KEY: "fake-key",
    LOHRA_PROVIDER_BASE_URL: "http://127.0.0.1:1/v1",
  };
  applyEnvFile(envFile, environment);
  const send = vi.spyOn(NativeChatHttpPort.prototype, "post").mockResolvedValue({
    status: 200,
    headers: new Headers({ "content-type": "text/event-stream" }),
    body: new TextEncoder().encode(
      'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    ),
  });
  const banner: string[] = [];
  const options: DashboardCommandOptions = {
    flags: new Map([
      ["--provider", "openrouter"],
      ["--model", "m"],
      ["--host", "127.0.0.1"],
    ]),
    environment,
    home,
    codexHome: join(home, "codex"),
    cwd: home,
    stderr: (line) => banner.push(line),
    port: 0,
  };
  const { ready, shutdown } = waitUntilBound(options);
  const dashboard = runDashboard(options);
  let socket: WebSocket | undefined;
  try {
    await Promise.race([ready, dashboard]);
    const url = banner.find((line) => line.startsWith("WebSocket:"))?.split(/\s+/u)[1];
    if (!url) throw new Error("missing dashboard URL");
    socket = new WebSocket(url);
    const submit = (method: string, params: object) =>
      socket?.send(JSON.stringify({ jsonrpc: "2.0", id: method, method, params }));
    const id = "demo-session";
    for await (const [data] of on(socket, "message", { signal: AbortSignal.timeout(5000) })) {
      const frame = JSON.parse((data as Buffer).toString("utf8")) as {
        id?: string;
        params?: { type: string };
        error?: unknown;
      };
      expect(frame.error).toBeUndefined();
      if (frame.params?.type === "gateway.ready") submit("session.create", { session_id: id });
      if (frame.id === "session.create") submit("prompt.submit", { session_id: id, text: "hi" });
      if (frame.params?.type === "message.complete") break;
    }
    expect(send).toHaveBeenCalledOnce();
    expect(JSON.parse(send.mock.calls[0]?.[0].body ?? "null")).toMatchObject({
      session_id: `lohra-${createHash("sha256").update(id).digest("hex")}`,
      trace: { trace_name: "lohra.turn", generation_name: "lohra.generation.1" },
      stream: true,
    });
  } finally {
    socket?.terminate();
    shutdown();
    await dashboard;
    send.mockRestore();
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);
