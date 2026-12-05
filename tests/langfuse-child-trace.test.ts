import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { runChat } from "../src/commands/chat.js";
import { NativeChatHttpPort } from "../src/transports/index.js";

interface Body {
  model: string;
  messages: { role: string; content: string }[];
  stream?: boolean;
  session_id?: string;
  trace?: { trace_name: string; trace_id: string; generation_name: string };
}

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tool(name: string, args: object) {
  const call = {
    id: "private-" + name,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
  return { content: null, tool_calls: [call] };
}

// Only the HTTP boundary is simulated. The coordinator starts a durable workflow
// and joins it by run_id in a later tool call, after run_workflow has returned.
function transport() {
  const requests: Body[] = [];
  const spec = {
    meta: { name: "private-workflow" },
    nodes: [
      { id: "private_node", type: "parallel", branches: ["private-a", "private-b"], retries: 1 },
    ],
  };
  vi.spyOn(NativeChatHttpPort.prototype, "post").mockImplementation(({ body }) => {
    const request = JSON.parse(body) as Body;
    requests.push(request);
    const { messages, stream } = request;
    const history = messages.filter((message) => message.role === "tool");
    let choice;
    if (stream) {
      const first =
        requests.filter((item) => item.stream && item.model === request.model).length === 1;
      // An incomplete tool call kills just this branch. Its retry is a new spawn.
      choice = first
        ? { delta: {}, finish_reason: "tool_calls" }
        : { delta: { content: "done" }, finish_reason: "stop" };
    } else {
      const result = history[0];
      const answer = !result
        ? tool("run_workflow", { spec })
        : history.length === 1
          ? tool("workflow_status", {
              run_id: (JSON.parse(result.content) as { run_id: string }).run_id,
              wait: true,
            })
          : { content: "finished" };
      choice = {
        message: { role: "assistant", ...answer },
        finish_reason: "tool_calls" in answer ? "tool_calls" : "stop",
      };
    }
    const data = JSON.stringify({ choices: [choice] });
    return Promise.resolve({
      status: 200,
      headers: new Headers({ "content-type": stream ? "text/event-stream" : "application/json" }),
      body: Buffer.from(stream ? `data: ${data}\n\ndata: [DONE]\n\n` : data),
    });
  });
  return requests;
}

async function workflow(model: string, flag: string) {
  const root = mkdtempSync(join(tmpdir(), "lohra-child-trace-"));
  roots.push(root);
  const home = join(root, ".lohra");
  const result = await runChat({
    input: "private-question",
    flags: new Map<string, string | true>([
      ["--provider", "openrouter"],
      ["--model", model],
      ["--json", true],
    ]),
    environment: {
      HOME: root,
      LOHRA_HOME: home,
      LOHRA_OPENROUTER_TRACE: flag,
      OPENROUTER_API_KEY: "private-key",
      LANGFUSE_PUBLIC_KEY: "private-incomplete",
    },
    home,
    codexHome: join(root, ".codex"),
    cwd: root,
  });
  expect(result.code, result.stderr).toBe(0);
  return (JSON.parse(result.stdout) as { session_id: string }).session_id;
}

it(
  "isolates concurrent workflows, correlating siblings and a respawn even when OTLP fails",
  { timeout: 30000 },
  async () => {
    vi.stubEnv("LOHRA_OPENROUTER_TRACE", "0");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const post = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", post);
    const requests = transport();
    const models = ["private-one", "private-two"];
    const ids = await Promise.all(models.map((model) => workflow(model, "1")));
    expect(warn.mock.calls).toEqual(Array(2).fill(["Langfuse OTLP: incomplete configuration"]));
    expect(post).not.toHaveBeenCalled();
    const turns = new Set<string>();
    for (const [index, id] of ids.entries()) {
      const calls = requests.filter((request) => request.model === models[index]);
      const parents = calls.filter((request) => !request.stream);
      const children = calls.filter((request) => request.stream);
      expect(parents).toHaveLength(3);
      expect(children).toHaveLength(3);
      const status = parents.at(-1)?.messages.at(-1)?.content ?? "";
      expect(JSON.parse(status)).toMatchObject({
        status: "degraded", // The failed first attempt remains in the audit trail.
        outputs: { private_node: ["done", "done"] },
      });
      const session = "lohra-" + createHash("sha256").update(id).digest("hex");
      const traceId = parents[0]?.trace?.trace_id ?? "";
      expect(traceId).toMatch(/^[a-f0-9]{32}$/u);
      turns.add(traceId);
      for (const call of calls) {
        expect(call.session_id).toBe(session);
        expect(call.trace).toEqual({
          trace_name: "lohra.turn",
          trace_id: traceId,
          generation_name: call.trace?.generation_name,
        });
        expect(call.trace?.generation_name).toMatch(
          /^lohra\.(?:child\.[a-f0-9]{16}\.[a-f0-9]{16}\.)?generation\.\d+$/u,
        );
      }
      const names = children.map((child) => child.trace?.generation_name ?? "");
      expect(new Set(names.map((name) => name.split(".")[2])).size).toBe(2);
      expect(new Set(names.map((name) => name.split(".")[3])).size).toBe(3);
    }
    expect(turns.size).toBe(2);
  },
);

it(
  "keeps the root opt-out in background children even when the process opts in",
  { timeout: 15000 },
  async () => {
    vi.stubEnv("LOHRA_OPENROUTER_TRACE", "1");
    const requests = transport();
    await workflow("private-disabled", "0");
    expect(requests.filter((request) => request.stream)).toHaveLength(3);
    for (const request of requests) {
      expect(request).not.toHaveProperty("session_id");
      expect(request).not.toHaveProperty("trace");
    }
  },
);
