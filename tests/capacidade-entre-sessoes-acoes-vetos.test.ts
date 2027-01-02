import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AnthropicMessagesModel,
  ChatCompletionsModel,
  ResponsesModel,
  type ModelTransport,
} from "../src/conversation/index.js";
import { createVisionAnalyzeHandler } from "../src/media/handlers.js";
import type { CapacityContext } from "../src/orchestration/capacity-action.js";
import { OrchestrationCore } from "../src/orchestration/core.js";
import { NonClosingTransport } from "../src/orchestration/non-closing-transport.js";
import { AuditRepository } from "../src/state/audit-repository.js";
import { CapacityRepository } from "../src/state/capacity-repository.js";
import { openStateDatabase, type StateConnection } from "../src/state/connection.js";
import { createBuiltinRegistry } from "../src/tools/builtins.js";
import { withToolCapacity } from "../src/tools/capacity.js";
import { toolResult } from "../src/tools/envelope.js";
import {
  AnthropicMessagesClient,
  AnthropicMessagesTransport,
  createChatCompletionsClient,
  createResponsesClient,
  type ChatHttpPort,
  type ChatHttpRequest,
} from "../src/transports/index.js";
import { OrchestrationChildRuntime } from "../src/workflow/orchestration-runtime.js";
import { sandboxDispatch } from "../src/workflow/sandbox.js";
import { WorkflowService } from "../src/workflow/service.js";
import { workflowToolHandlers } from "../src/workflow/tool.js";

let root: string;
let db: StateConnection;
let repo: CapacityRepository;
let capacity: CapacityContext;
let core: OrchestrationCore;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lohra-vetos-"));
  db = openStateDatabase(join(root, "state.db"));
  repo = new CapacityRepository(db.database, 1);
  capacity = {
    repo,
    origin: "segredo-local",
    canStart: () => true,
    wait: { attempts: 120, intervalMs: 5 },
  };
  core = new OrchestrationCore({
    runChild: () => Promise.reject(new Error("agente indevido")),
    idSource: () => "filho",
    maxSubsessions: 1,
    maxParallel: 1,
    buildSubagentPrompt: () => "tarefa",
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await core.shutdown(root);
  db.close();
  rmSync(root, { recursive: true, force: true });
});

function phases() {
  return db.database
    .prepare("SELECT phase, kind FROM capacity_operations ORDER BY generation")
    .all();
}

function occupy() {
  const other = new CapacityRepository(db.database, 1);
  const ticket = other.enqueue({ id: "filho", origin: "outra", kind: "tool" });
  expect(other.reserve(ticket) && other.start(ticket)).toBe(true);
  return () => {
    expect(other.complete(ticket)).toBe(true);
  };
}

function vision(runner: ModelTransport, guard?: CapacityContext) {
  const registry = createBuiltinRegistry({
    vision_analyze: createVisionAnalyzeHandler({ runner, model: "local", localRoot: root }),
  });
  const dispatch = withToolCapacity(registry.dispatch.bind(registry), guard, registry);
  return (signal: AbortSignal) =>
    dispatch(
      "vision_analyze",
      {
        url: "data:image/png;base64,QQ==",
        capacity: { origin: "ignorar", canStart: true },
      },
      { signal },
    );
}

const modes = ["chat", "chat-stream", "anthropic", "anthropic-stream", "responses"] as const;
type Mode = (typeof modes)[number];

function model(mode: Mode, http: ChatHttpPort, context?: CapacityContext): ModelTransport {
  const opts = { http, ...(context === undefined ? {} : { capacity: context }) };
  if (mode === "responses")
    return new ResponsesModel(
      createResponsesClient({ baseUrl: "http://127.0.0.1:9", token: "teste" }, opts),
    );
  if (mode.startsWith("anthropic"))
    return new AnthropicMessagesModel(
      new AnthropicMessagesClient({
        ...opts,
        baseUrl: "http://127.0.0.1:9",
        apiKey: "teste",
        transport: new AnthropicMessagesTransport(),
      }),
      mode === "anthropic-stream",
    );
  return new ChatCompletionsModel(
    createChatCompletionsClient("openai", { OPENAI_API_KEY: "teste" }, opts),
    mode === "chat-stream",
  );
}

function answer(mode: Mode) {
  const replies = {
    chat: '{"choices":[{"message":{"content":"ok"},"finish_reason":"stop"}]}',
    "chat-stream": 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
    anthropic: '{"content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn","usage":{}}',
    "anthropic-stream": [
      'data: {"type":"message_start","message":{"content":[]}}',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
      'data: {"type":"content_block_stop","index":0}',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}',
      'data: {"type":"message_stop"}',
      "",
    ].join("\n\n"),
    responses:
      'data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"ok"}]}],"usage":{}}}\n\n',
  };
  return Promise.resolve({ status: 200, headers: new Headers(), body: Buffer.from(replies[mode]) });
}

describe("visão com capacidade local", () => {
  it.each(["sinal da ferramenta", "sinal da sessão", "revogação", "prazo", "normal"])(
    "revalida %s após a fila",
    async (mode) => {
      const release = occupy();
      const clock = Date.now();
      const now = vi.spyOn(Date, "now").mockReturnValue(clock);
      const abort = new AbortController();
      let allowed = true;
      const guard: CapacityContext = {
        ...capacity,
        canStart: () => allowed,
        deadlineMs: clock + 1000,
        ...(mode === "sinal da sessão" ? { signal: abort.signal } : {}),
      };
      const post = vi.fn(() => answer("chat"));
      const invoke = vision(model("chat", { post }, capacity), guard);
      const result = invoke(
        mode === "sinal da sessão" ? new AbortController().signal : abort.signal,
      );
      await vi.waitFor(
        () => {
          expect(phases()).toEqual([
            { phase: "active", kind: "tool" },
            { phase: "queued", kind: "http" },
          ]);
        },
        { interval: 5 },
      );
      if (mode.startsWith("sinal")) abort.abort(new Error("segredo-local"));
      if (mode === "revogação") allowed = false;
      if (mode === "prazo") now.mockReturnValue(clock + 1001);
      release();
      const output = await result;
      expect(output).not.toContain("segredo-local");
      expect(post).toHaveBeenCalledTimes(mode === "normal" ? 1 : 0);
      if (mode === "normal") expect(output).toContain("analysis");
      else if (mode === "prazo") expect(output).toContain("CAPACITY_DEADLINE");
      else if (mode === "revogação") expect(output).toContain("CAPACITY_DENIED");
      else expect(output).toContain("CAPACITY_CANCELLED");
      expect(phases()).toEqual([]);
    },
  );

  it.each(modes)(
    "aplica o veto em nova tentativa de %s e não serializa o contexto",
    async (mode) => {
      let allowed = true;
      const sent: ChatHttpRequest[] = [];
      const http: ChatHttpPort = {
        post(request) {
          sent.push(request);
          if (sent.length === 1) {
            allowed = false;
            return Promise.resolve({
              status: 503,
              headers: new Headers({ "retry-after-ms": "5" }),
              body: Buffer.from("{}"),
            });
          }
          return answer(mode);
        },
      };
      const call = vision(model(mode, http, capacity), { ...capacity, canStart: () => allowed });
      const output = await call(new AbortController().signal);
      expect(sent).toHaveLength(1);
      expect(JSON.stringify(sent)).not.toMatch(/segredo-local|ignorar|canStart|capacity/u);
      expect(output).toContain("CAPACITY_DENIED");
      expect(phases()).toEqual([]);
    },
  );

  it("nega visão antes de entregar a imagem ao modelo se a autorização mudar no preparo", async () => {
    const runner = model("chat", { post: () => answer("chat") });
    const complete = vi.spyOn(runner, "complete");
    let allowed = true;
    const invoke = vision(runner, { ...capacity, canStart: () => allowed });
    const result = invoke(new AbortController().signal);
    allowed = false;
    expect(await result).toContain("CAPACITY_DENIED");
    expect(complete).not.toHaveBeenCalled();
    expect(phases()).toEqual([]);
  });

  it.each(["fallback", "cancelamento"])("barra nova tentativa após %s de visão", async (mode) => {
    const controller = new AbortController();
    let allowed = true;
    const post = vi.fn(() => {
      allowed = mode === "cancelamento";
      if (allowed) controller.abort(new Error("segredo-local"));
      return Promise.resolve({
        status: allowed ? 503 : 400,
        headers: new Headers({ "retry-after-ms": "5" }),
        body: Buffer.from('{"error":{"message":"stream_options"}}'),
      });
    });
    const call = vision(model("chat-stream", { post }, capacity), {
      ...capacity,
      canStart: () => allowed,
    });
    const output = await call(controller.signal);
    expect(post).toHaveBeenCalledOnce();
    expect(output).not.toContain("segredo-local");
    expect(output).toContain(mode === "cancelamento" ? "CAPACITY_CANCELLED" : "CAPACITY_DENIED");
    expect(phases()).toEqual([]);
  });

  it.each(["cliente", "origem", "repositório"])(
    "não substitui as regras do cliente em caso de veto ou conflito de %s",
    async (mode) => {
      const post = vi.fn(() => answer("chat"));
      const clientContext = {
        ...capacity,
        canStart: () => mode !== "cliente",
        origin: mode === "origem" ? "outra" : capacity.origin,
        repo: mode === "repositório" ? new CapacityRepository(db.database, 1) : repo,
      };
      const call = vision(model("chat", { post }, clientContext), capacity);
      const output = await call(new AbortController().signal);
      expect(output).toContain(
        mode === "cliente" ? "CAPACITY_DENIED" : "CAPACITY_CONTEXT_CONFLICT",
      );
      expect(output).not.toContain("segredo-local");
      expect(post).not.toHaveBeenCalled();
      expect(phases()).toEqual([]);
    },
  );

  it.each(modes)("preserva o mesmo corpo e os cabeçalhos de %s com e sem teto", async (mode) => {
    const requests: ChatHttpRequest[] = [];
    const occupancy: unknown[] = [];
    const http: ChatHttpPort = {
      post(req) {
        requests.push(req);
        occupancy.push(phases());
        return answer(mode);
      },
    };
    // O cliente pode ser compartilhado. Apenas a segunda chamada tem contexto.
    const runner = new NonClosingTransport(model(mode, http));
    const signal = new AbortController().signal;
    const plain = await vision(runner)(signal);
    const guarded = await vision(runner, capacity)(signal);
    expect(plain).toContain('"analysis":"ok"');
    expect(guarded).toBe(plain);
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1])).toBe(JSON.stringify(requests[0]));
    expect(occupancy).toEqual([[], [{ phase: "active", kind: "http" }]]);
    expect(phases()).toEqual([]);
  });
});

describe("última checagem do sandbox", () => {
  it.each(["normal", "prazo", "posse", "permissão", "sinal"])(
    "confere %s após resolver fsAllow, sem repetir o sandbox",
    async (mode) => {
      const initial = Date.now();
      const now = vi.spyOn(Date, "now").mockReturnValue(initial);
      const signal = new AbortController();
      let allowed = true;
      const context = { ...capacity, signal: signal.signal, canStart: () => allowed };
      const execute = vi.fn(() => Promise.resolve(toolResult()));
      const runtime = new OrchestrationChildRuntime(
        core,
        withToolCapacity(execute, context),
        context,
      );
      let checks = 0;
      const handle = runtime.installLeafSandbox({
        runId: "run",
        fence: 1,
        wrap: (base) =>
          sandboxDispatch(base, {
            workingRoot: root,
            tainted: false,
            policy: {
              egressAllow: [],
              get fsAllow() {
                checks++;
                if (mode === "prazo") now.mockReturnValue(initial + 75);
                if (mode === "posse") handle.dispose();
                if (mode === "permissão") allowed = false;
                if (mode === "sinal") signal.abort(new Error("segredo-local"));
                return [];
              },
            },
          }),
      });
      const result = await runtime.callTool({
        name: "read_file",
        args: { path: join(root, "entrada") },
        timeoutSeconds: 0.04,
        causalContext: {
          runId: "run",
          segmentId: "s",
          nodePath: ["n"],
          cellId: "c",
          role: "call",
          attempt: 1,
          turn: 1,
        },
      });
      handle.dispose();
      expect(checks).toBe(1);
      expect(execute).toHaveBeenCalledTimes(mode === "normal" ? 1 : 0);
      expect(result.status).toBe(mode === "normal" ? "ok" : mode === "prazo" ? "timeout" : "error");
      expect(result.output).not.toContain("segredo-local");
      expect(phases()).toEqual([]);
    },
  );
});

it.each([true, false])(
  "workflow_audit drena e lê o registro real com ocupação da única vaga = %s",
  async (occupied) => {
    const release = occupied ? occupy() : undefined;
    const blocked = { ...capacity, wait: { attempts: 1, intervalMs: 1 } };
    const runtime = new OrchestrationChildRuntime(core);
    const service = new WorkflowService({ runtime, homeRoot: root, environment: {} });
    const audit = new AuditRepository(db.database, { environment: {} });
    const query = vi.spyOn(audit, "query");
    const flush = vi.spyOn(service, "auditPendingAfterFlush");
    const registry = createBuiltinRegistry(workflowToolHandlers(service, audit));
    const dispatch = withToolCapacity(registry.dispatch.bind(registry), blocked, registry);
    const enqueue = vi.spyOn(repo, "enqueue");
    try {
      const result = await dispatch("workflow_audit", { run_id: "ativo" });
      expect(result).toContain('"ok":true');
      expect(flush).toHaveBeenCalledOnce();
      expect(query).toHaveBeenCalledOnce();
      expect(enqueue).not.toHaveBeenCalled();
      expect(phases()).toEqual(occupied ? [{ phase: "active", kind: "tool" }] : []);
      registry.register({
        name: "workflow_audit",
        toolset: "mcp-audit",
        override: true,
        schema: { description: "", parameters: {} },
        handler: () => toolResult(),
      });
      const external = withToolCapacity(registry.dispatch.bind(registry), blocked, registry);
      if (occupied)
        await expect(external("workflow_audit", {})).rejects.toThrow("CAPACITY_WAIT_EXHAUSTED");
      else await expect(external("workflow_audit", {})).resolves.toEqual(toolResult());
      expect(enqueue).toHaveBeenCalledOnce();
    } finally {
      release?.();
      await service.shutdown();
    }
  },
);
