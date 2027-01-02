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

interface DashboardHarness {
  readonly root: string;
  readonly home: string;
  readonly heldPrompts: Set<string>;
  readonly followUps: Map<string, ToolCall>;
  readonly toolOutputs: Map<string, string>;
  readonly prompts: Map<string, string>;
  readonly createSession: (sessionId?: string) => Promise<string>;
  readonly submit: (sessionId: string, text: string) => Promise<void>;
  readonly runTool: (sessionId: string, text: string, call: ToolCall) => Promise<string>;
}

async function withDashboard(test: (harness: DashboardHarness) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "lohra-dashboard-session-state-"));
  const home = join(root, ".lohra");
  mkdirSync(home);
  const calls = new Map<string, ToolCall>();
  const heldPrompts = new Set<string>();
  const followUps = new Map<string, ToolCall>();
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
      const followUp = [...followUps.entries()].find(([text]) =>
        messages.some((message) => message.content?.includes(text)),
      );
      if (followUp !== undefined) {
        const [text, call] = followUp;
        if (last?.role !== "tool") {
          sendTool(response, call, ++ordinal);
          return;
        }
        toolOutputs.set(text, last.content ?? "");
      }
      const call = calls.get(user);
      if (last?.role === "user") {
        prompts.set(user, messages.find((message) => message.role === "system")?.content ?? "");
        if (heldPrompts.has(user)) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.flushHeaders();
          return;
        }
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
    async function submit(sessionId: string, text: string): Promise<void> {
      await rpc("prompt.submit", { session_id: sessionId, text });
      const completed = await nextFrame(
        (frame) =>
          frame.params?.type === "message.complete" && frame.params.session_id === sessionId,
      );
      expect(completed.params?.payload?.status).toBe("complete");
    }
    await test({
      root,
      home,
      heldPrompts,
      followUps,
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
      submit,
      runTool: async (sessionId, text, call) => {
        calls.set(text, call);
        await submit(sessionId, text);
        const output = toolOutputs.get(text);
        if (output === undefined) throw new Error(`missing tool result for ${text}`);
        return output;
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
    await withWorkflowDashboard(async (harness, read, fetchPage, downloads) => {
      const first = await harness.createSession();
      const second = await harness.createSession();
      const web = await startAndWait(harness, first, "read web", fetchPage);
      expect(web).toContain("fixture web document");
      expect(downloads).toEqual([webFixtureUrl]);

      const same = await startAndWait(harness, first, "read from original session", read);
      expect(same).toContain("tainted run: filesystem access is disabled");
      const other = await startAndWait(harness, second, "read from separate session", read);
      expect(other).toContain("fixture local document");
    });
  });

  it("keeps the run's web origin when a separate session resumes it", async () => {
    await withWorkflowDashboard(async (harness, read, fetchPage, downloads) => {
      const first = await harness.createSession();
      const second = await harness.createSession();
      const runId = await startWorkflow(harness, first, "pause after reading web", [
        callNode("page", fetchPage),
        { id: "review", type: "checkpoint", prompt: "continue?", depends_on: ["page"] },
        { ...callNode("local", read), depends_on: ["review"] },
      ]);
      const paused = await waitWorkflow(harness, first, runId, "wait for review");
      expect(JSON.parse(paused)).toMatchObject({ status: "paused", pause_reason: "checkpoint" });
      const resumed = await harness.runTool(second, "answer review", {
        name: "run_workflow",
        args: { resume_run_id: runId, checkpoint_answers: { review: "continue" } },
      });
      expect(JSON.parse(resumed)).toMatchObject({ run_id: runId, status: "started" });
      const result = await waitWorkflow(harness, second, runId, "wait for resumed workflow");
      expect(result).toContain("tainted run: filesystem access is disabled");
      expect(downloads).toEqual([webFixtureUrl]);
      expect(await startAndWait(harness, second, "read outside resumed workflow", read)).toContain(
        "fixture local document",
      );
    });
  });

  it.each([
    ["workflow_steer", true],
    ["steer_session", true],
    ["delegate_task", true],
    ["steer_session", false],
  ] as const)(
    "%s delivers a follow-up and preserves its session origin (web %s)",
    async (tool, fromWeb) => {
      await withWorkflowDashboard(async (harness, read, fetchPage) => {
        const sender = await harness.createSession();
        const recipient = await harness.createSession();
        const leafPrompt = "wait for a document";
        const followUp = "received fixture document for review";
        harness.heldPrompts.add(leafPrompt);
        harness.followUps.set(followUp, read);

        const origin = await startAndWait(harness, sender, "obtain a web document", fetchPage);
        expect(origin).toContain("fixture web document");
        const operator = fromWeb ? sender : await harness.createSession();
        const runId = await startWorkflow(harness, recipient, "review with follow-up", [
          { id: "leaf", type: "agent", prompt: leafPrompt },
        ]);
        await vi.waitFor(() => {
          expect(harness.prompts.has(leafPrompt)).toBe(true);
        });
        const audit = await harness.runTool(recipient, "identify the active leaf", {
          name: "workflow_audit",
          args: { run_id: runId, event_type: "leaf.started" },
        });
        const { events } = JSON.parse(audit) as {
          events: { readonly identity: { readonly sub_id: string } }[];
        };
        const subId = events[0]?.identity.sub_id;
        if (!subId) throw new Error("missing active leaf id");
        const args =
          tool === "workflow_steer"
            ? { run_id: runId, sub_id: subId, message: followUp }
            : tool === "steer_session"
              ? { sub_id: subId, text: followUp }
              : { resume_id: subId, tasks: [followUp] };
        const accepted = await harness.runTool(operator, "send a follow-up", { name: tool, args });
        expect(JSON.parse(accepted)).toMatchObject({ ok: true });
        await waitWorkflow(harness, recipient, runId, "wait for review with follow-up");
        expect(harness.toolOutputs.get(followUp)).toContain(
          fromWeb ? "tainted run: filesystem access is disabled" : "fixture local document",
        );
        expect(
          await startAndWait(harness, recipient, "read from another workflow", read),
        ).toContain("fixture local document");
      });
    },
  );
});

const webFixtureUrl = "https://example.com/dashboard-fixture";

async function withWorkflowDashboard(
  test: (
    harness: DashboardHarness,
    read: ToolCall,
    fetchPage: ToolCall,
    downloads: readonly string[],
  ) => Promise<void>,
) {
  const originalTransport = currentWebTransport();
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
    await withDashboard(async (harness) => {
      const { root, home } = harness;
      const localPath = join(root, "document.txt");
      writeFileSync(localPath, "fixture local document");
      writeFileSync(
        join(home, "workflow_policy.json"),
        JSON.stringify({ fs_allow: [root], egress_allow: ["example.com"] }),
      );
      await test(
        harness,
        { name: "read_file", args: { path: localPath } },
        { name: "web_fetch", args: { url: webFixtureUrl } },
        downloads,
      );
    });
  } finally {
    setWebTransport(originalTransport);
  }
}

function callNode(id: string, call: ToolCall): Readonly<Record<string, unknown>> {
  return { id, type: "call", tool: call.name, args: call.args };
}

async function startWorkflow(
  harness: DashboardHarness,
  session: string,
  name: string,
  nodes: readonly Readonly<Record<string, unknown>>[],
): Promise<string> {
  const started = await harness.runTool(session, name, {
    name: "run_workflow",
    args: { spec: { meta: { name }, nodes } },
  });
  const { run_id: runId } = JSON.parse(started) as { run_id?: string };
  if (!runId) throw new Error(`failed to start ${name}: ${started}`);
  return runId;
}

function waitWorkflow(
  harness: DashboardHarness,
  session: string,
  runId: string,
  text: string,
): Promise<string> {
  return harness.runTool(session, text, {
    name: "workflow_status",
    args: { run_id: runId, wait: true },
  });
}

async function startAndWait(
  harness: DashboardHarness,
  session: string,
  name: string,
  call: ToolCall,
): Promise<string> {
  const runId = await startWorkflow(harness, session, name, [callNode("read", call)]);
  return waitWorkflow(harness, session, runId, `wait for ${name}`);
}
