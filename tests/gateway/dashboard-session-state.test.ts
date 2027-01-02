import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { runDashboard, type DashboardCommandOptions } from "../../src/commands/dashboard.js";
import { registerProvider } from "../../src/providers/registry.js";
import { currentWebTransport, setWebTransport } from "../../src/web/tool.js";
import { waitUntilBound } from "../helpers/wait-until-bound.js";

interface ToolCall {
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
}

interface ProviderMessage {
  readonly role: string;
  readonly content: string | null;
}

interface Frame {
  readonly id?: number;
  readonly result?: { readonly session_id?: string };
  readonly params?: {
    readonly type: string;
    readonly session_id?: string;
    readonly payload?: { readonly status?: string };
  };
}

function sendSse(response: ServerResponse, delta: Readonly<Record<string, unknown>>, stop: string) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(
    `data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: stop }] })}\n\n` +
      "data: [DONE]\n\n",
  );
}

function sendTool(response: ServerResponse, call: ToolCall, ordinal: number) {
  sendSse(
    response,
    {
      tool_calls: [
        {
          index: 0,
          id: `call-${String(ordinal)}`,
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        },
      ],
    },
    "tool_calls",
  );
}

async function withDashboard(
  test: (harness: {
    readonly root: string;
    readonly home: string;
    readonly calls: Map<string, ToolCall>;
    readonly toolOutputs: Map<string, string>;
    readonly prompts: Map<string, string>;
    readonly createSession: (sessionId?: string) => Promise<string>;
    readonly submit: (sessionId: string, text: string) => Promise<void>;
  }) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "lohra-dashboard-session-state-"));
  const home = join(root, ".lohra");
  mkdirSync(home);
  const calls = new Map<string, ToolCall>();
  const toolOutputs = new Map<string, string>();
  const prompts = new Map<string, string>();
  let ordinal = 0;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const { messages } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages: ProviderMessage[];
      };
      const last = messages.at(-1);
      const user = messages.findLast((message) => message.role === "user")?.content ?? "";
      const call = calls.get(user);
      if (last?.role === "user") {
        prompts.set(user, messages.find((message) => message.role === "system")?.content ?? "");
        if (call !== undefined) {
          sendTool(response, call, ++ordinal);
          return;
        }
      }
      if (last?.role === "tool") toolOutputs.set(user, last.content ?? "");
      sendSse(response, { content: "ok" }, "stop");
    });
  });
  server.listen(0, "127.0.0.1");
  let dashboard: Promise<number> | undefined;
  let shutdown: (() => void) | undefined;
  let socket: WebSocket | undefined;
  try {
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("missing provider port");
    const provider = "dashboard-session-state-fixture";
    registerProvider({
      name: provider,
      apiMode: "chat_completions",
      aliases: [],
      displayName: "Dashboard session fixture",
      description: "Local scripted provider",
      signupUrl: "",
      envVars: [],
      baseUrl: `http://127.0.0.1:${String(address.port)}/v1`,
      modelsUrl: "",
      requiresApiKey: false,
      supportsVision: false,
      fallbackModels: ["fixture"],
      defaultMaxTokens: 256,
      defaultAuxModel: "",
    });
    const options: DashboardCommandOptions = {
      flags: new Map([["--provider", provider]]),
      environment: { HOME: root, LOHRA_HOME: home, PATH: process.env.PATH },
      home,
      cwd: root,
      codexHome: join(root, "codex"),
      port: 0,
      stderr: (line) => {
        if (line.startsWith("WebSocket:")) wsUrl = line.slice("WebSocket:".length).trim();
      },
    };
    let wsUrl = "";
    const bound = waitUntilBound(options);
    shutdown = bound.shutdown;
    dashboard = runDashboard(options);
    await Promise.race([
      bound.ready,
      dashboard.then((code) => {
        throw new Error(`dashboard exited early (${String(code)})`);
      }),
    ]);
    if (!wsUrl) throw new Error("missing dashboard WebSocket URL");
    socket = new WebSocket(wsUrl);
    const ws = socket;
    const frames: Frame[] = [];
    ws.on("message", (frame: Buffer) => frames.push(JSON.parse(frame.toString()) as Frame));
    const nextFrame = (predicate: (frame: Frame) => boolean) =>
      vi.waitFor(() => {
        const index = frames.findIndex(predicate);
        if (index < 0) throw new Error("waiting for a dashboard frame");
        const [frame] = frames.splice(index, 1);
        if (frame === undefined) throw new Error("missing dashboard frame");
        return frame;
      });
    await nextFrame((frame) => frame.params?.type === "gateway.ready");
    let requestId = 0;
    async function rpc(method: string, params: Readonly<Record<string, unknown>>) {
      const id = ++requestId;
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      const { result } = await nextFrame((frame) => frame.id === id);
      if (!result) throw new Error(`dashboard RPC failed: ${method}`);
      return result;
    }
    await test({
      root,
      home,
      calls,
      toolOutputs,
      prompts,
      createSession: async (requested) => {
        const { session_id: sessionId } = await rpc(
          "session.create",
          requested === undefined ? {} : { session_id: requested },
        );
        if (sessionId === undefined) throw new Error("missing session ID");
        return sessionId;
      },
      submit: async (sessionId, text) => {
        await rpc("prompt.submit", { session_id: sessionId, text });
        const completed = await nextFrame(
          (frame) =>
            frame.params?.type === "message.complete" && frame.params.session_id === sessionId,
        );
        expect(completed.params?.payload?.status).toBe("complete");
      },
    });
  } finally {
    socket?.terminate();
    shutdown?.();
    await dashboard;
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    rmSync(root, { recursive: true, force: true });
  }
}

function commitInstructions(root: string, instructions: string, subject: string): string {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "--quiet");
  writeFileSync(join(root, "AGENTS.md"), instructions);
  git("add", "AGENTS.md");
  git(
    "-c",
    "user.name=Dashboard Fixture",
    "-c",
    "user.email=dashboard@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "-m",
    subject,
  );
  return git("rev-parse", "--short", "HEAD");
}

describe("dashboard session state (#1229)", () => {
  it("captures git and instructions at creation and keeps them when the session is reopened", async () => {
    await withDashboard(async ({ root, createSession, submit, prompts }) => {
      const firstRevision = commitInstructions(
        root,
        "FIRST-PROJECT-INSTRUCTIONS",
        "first-project-revision",
      );
      const first = await createSession();
      const secondRevision = commitInstructions(
        root,
        "SECOND-PROJECT-INSTRUCTIONS",
        "second-project-revision",
      );
      const second = await createSession();

      await submit(second, "new session");
      await submit(first, "first turn of the original session");
      expect(await createSession(first)).toBe(first);
      await submit(first, "reopened original session");

      expect(prompts.get("new session")).toContain(`${secondRevision} second-project-revision`);
      expect(prompts.get("new session")).toContain("SECOND-PROJECT-INSTRUCTIONS");
      expect(prompts.get("first turn of the original session")).toContain(
        `${firstRevision} first-project-revision`,
      );
      expect(prompts.get("first turn of the original session")).toContain(
        "FIRST-PROJECT-INSTRUCTIONS",
      );
      expect(prompts.get("first turn of the original session")).not.toContain(
        "SECOND-PROJECT-INSTRUCTIONS",
      );
      expect(prompts.get("reopened original session")).toBe(
        prompts.get("first turn of the original session"),
      );
    });
  });

  it("retains web origin in its own session and allows another session to read the local fixture", async () => {
    const originalTransport = currentWebTransport();
    const url = "https://example.com/dashboard-fixture";
    const downloads: string[] = [];
    setWebTransport({
      resolver: () => [{ address: "93.184.216.34", family: 4 }],
      connector: {
        request: (request) => {
          downloads.push(request.url);
          const body = [Buffer.from("fixture web document")].values();
          return Promise.resolve({
            status: 200,
            headers: { "content-type": "text/plain" },
            peer: "93.184.216.34",
            stream: {
              next: () => Promise.resolve(body.next()),
              cancel: () => Promise.resolve(),
            },
          });
        },
      },
    });
    try {
      await withDashboard(async ({ root, home, calls, toolOutputs, createSession, submit }) => {
        const localPath = join(root, "document.txt");
        writeFileSync(localPath, "fixture local document");
        writeFileSync(
          join(home, "workflow_policy.json"),
          JSON.stringify({ fs_allow: [root], egress_allow: ["example.com"] }),
        );
        const first = await createSession();
        const second = await createSession();
        async function workflow(session: string, name: string, call: ToolCall) {
          calls.set(name, {
            name: "run_workflow",
            args: {
              spec: {
                meta: { name },
                nodes: [{ id: "read", type: "call", tool: call.name, args: call.args }],
              },
            },
          });
          await submit(session, name);
          const started = JSON.parse(toolOutputs.get(name) ?? "{}") as { run_id?: string };
          expect(started.run_id).toEqual(expect.any(String));
          const wait = `wait for ${name}`;
          calls.set(wait, {
            name: "workflow_status",
            args: { run_id: started.run_id, wait: true },
          });
          await submit(session, wait);
          return toolOutputs.get(wait);
        }
        const web = await workflow(first, "read web", { name: "web_fetch", args: { url } });
        expect(web).toContain("fixture web document");
        expect(downloads).toEqual([url]);

        const read = { name: "read_file", args: { path: localPath } };
        const same = await workflow(first, "read from original session", read);
        expect(same).toContain("tainted run: filesystem access is disabled");
        const other = await workflow(second, "read from separate session", read);
        expect(other).toContain("fixture local document");
      });
    } finally {
      setWebTransport(originalTransport);
    }
  });
});
