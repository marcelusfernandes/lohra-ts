import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ClientPool } from "../src/agent/client-pool.js";
import {
  buildOrchestrationCore,
  orchestrationToolHandlers,
} from "../src/orchestration/chat-wiring.js";
import { getProviderProfile } from "../src/providers/index.js";
import { SessionRepository } from "../src/state/index.js";
import { AuxClient } from "../src/agent/auxiliary.js";
import type { CapacityContext } from "../src/orchestration/capacity-action.js";
import { waitForCapacity } from "../src/orchestration/capacity-wait.js";
import { OrchestrationCore } from "../src/orchestration/core.js";
import { CapacityRepository } from "../src/state/capacity-repository.js";
import { openStateDatabase, type StateConnection } from "../src/state/connection.js";
import { createBuiltinRegistry } from "../src/tools/builtins.js";
import { withToolCapacity } from "../src/tools/capacity.js";
import { toolResult } from "../src/tools/envelope.js";
import {
  AnthropicMessagesClient,
  ChatCompletionsTransport,
  NativeChatHttpPort,
  createChatCompletionsClient,
  buildClient,
  createResponsesClient,
  type ChatHttpPort,
} from "../src/transports/index.js";
import { capacityHttpPort } from "../src/transports/capacity.js";
import { OrchestrationChildRuntime } from "../src/workflow/orchestration-runtime.js";

let root: string;
let db: StateConnection;
let repo: CapacityRepository;
let capacity: CapacityContext;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lohra-capacidade-acoes-"));
  db = openStateDatabase(join(root, "state.db"));
  repo = new CapacityRepository(db.database, 1);
  capacity = {
    repo,
    origin: "privado",
    canStart: () => true,
    wait: { attempts: 120, intervalMs: 5 },
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
function operations() {
  return db.database
    .prepare(
      "SELECT phase, kind, generation, renewals FROM capacity_operations ORDER BY generation",
    )
    .safeIntegers(false)
    .all();
}
function occupy() {
  const owner = new CapacityRepository(db.database, 1);
  const t = owner.enqueue({ id: "held", origin: "outra", kind: "tool" });
  expect(owner.reserve(t) && owner.start(t)).toBe(true);
  return () => {
    expect(owner.complete(t)).toBe(true);
  };
}

describe("duas esperas para a mesma geração", () => {
  for (const phase of ["reserved", "active"])
    for (const mode of ["normal", "cancel", "sobreposta"])
      for (const kind of ["http", "tool"] as const)
        for (const intervalMs of [2, 8]) {
          it(`${phase}, ${mode}, ${kind}, intervalo ${String(intervalMs)} ms`, async () => {
            const release = occupy();
            const ticket = repo.enqueue({ id: "pedido", origin: "principal", kind });
            const abort = new AbortController();
            const first = waitForCapacity(repo, ticket, { attempts: 2, intervalMs: 1 });
            const second = waitForCapacity(repo, repo.enqueue(ticket), {
              attempts: mode === "sobreposta" ? 5 : 2,
              intervalMs,
              signal: abort.signal,
            });
            release();
            expect(await first).toBe(true);
            if (phase === "active") expect(repo.start(ticket)).toBe(true);
            const before = operations();
            if (mode === "cancel") abort.abort();
            expect(await second).toBe(false);
            expect(operations()).toEqual(before);
            if (phase === "reserved") expect(repo.start(ticket)).toBe(true);
            expect(repo.start(ticket)).toBe(false);
            expect(repo.complete(ticket)).toBe(true);
            expect(repo.complete(ticket)).toBe(false);
          });
        }
});

const modelReply = JSON.stringify({
  choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 3, completion_tokens: 2 },
});
function client(http: ChatHttpPort, context: CapacityContext = capacity) {
  return createChatCompletionsClient(
    "openai",
    { OPENAI_API_KEY: "teste" },
    { http, capacity: context },
  );
}
it("não altera a rota nem a telemetria da compactação e da chamada principal", async () => {
  const http: ChatHttpPort = {
    post(req) {
      expect(operations()).toMatchObject([{ kind: "http", phase: "active" }]);
      expect(req.url).toBe("https://api.openai.com/v1/chat/completions");
      expect(req.headers.authorization).toBe("Bearer teste");
      expect(JSON.stringify(req)).not.toContain(capacity.origin);
      return Promise.resolve({
        status: 200,
        headers: new Headers(),
        body: Buffer.from(modelReply),
      });
    },
  };
  const primary = client(http);
  const aux = new AuxClient({
    client: primary,
    transport: new ChatCompletionsTransport(),
    chosenModel: "grande",
    defaultAuxModel: "pequeno",
  }).auxTelemetry();
  expect((await primary.create({})).content).toBe("ok");
  expect(await aux.summarize("resumir")).toBe("ok");
  expect(aux.calls()).toBe(1);
  expect(aux.usage()).toMatchObject({ inputTokens: 3, outputTokens: 2 });
  expect(operations()).toEqual([]);
});

it("abortar o leitor devolve a falha original, mas espera a limpeza física para a baixa", async () => {
  const started = barrier(),
    cleanup = barrier(),
    abort = new AbortController();
  const http = new NativeChatHttpPort(() =>
    Promise.resolve(
      new Response(
        new ReadableStream({
          pull() {
            started.release();
          },
          cancel() {
            return cleanup.promise;
          },
        }),
      ),
    ),
  );
  const reading = client(http).stream({}, {}, abort.signal);
  await started.promise;
  abort.abort();
  try {
    await expect(reading).rejects.toMatchObject({ name: "StreamAbortedError" });
    expect(operations()).toMatchObject([{ kind: "http", phase: "active" }]);
  } finally {
    cleanup.release();
  }
  await vi.waitFor(() => {
    expect(operations()).toEqual([]);
  });
});

it("conserva o caminho direto sem contexto e recusa por permissão antes da fila", async () => {
  const base = vi.fn(() => Promise.resolve(toolResult()));
  expect(withToolCapacity(base)).toBe(base);
  const dispatch = withToolCapacity(base, { ...capacity, canStart: () => false });
  await expect(dispatch("read_file", {})).rejects.toThrow(/CAPACITY/u);
  expect(base).not.toHaveBeenCalled();
  expect(operations()).toEqual([]);
});

function workflow(base: ReturnType<typeof withToolCapacity>) {
  const core = new OrchestrationCore({
    runChild: () => Promise.reject(new Error("sem agente")),
    idSource: () => "filho",
    maxSubsessions: 1,
    maxParallel: 1,
    buildSubagentPrompt: () => "tarefa",
  });
  const runtime = new OrchestrationChildRuntime(core, withToolCapacity(base, capacity), capacity);
  const handle = runtime.installLeafSandbox({ runId: "fluxo", fence: 1, wrap: (raw) => raw });
  const call = (timeoutSeconds: number) =>
    runtime.callTool({
      name: "read_file",
      args: { path: "entrada" },
      timeoutSeconds,
      causalContext: {
        runId: "fluxo",
        segmentId: "a",
        nodePath: ["um"],
        cellId: "c",
        role: "call",
        attempt: 1,
        turn: 1,
      },
    });
  return { handle, call };
}

it("o prazo do pai não baixa a ferramenta sem agente e a composição não cobra em dobro", async () => {
  const blocked = barrier(),
    started = barrier();
  const { call } = workflow(async () => {
    started.release();
    await blocked.promise;
    return toolResult();
  });
  try {
    const pending = call(0.1);
    await started.promise;
    expect(await pending).toMatchObject({ status: "timeout" });
    expect(operations()).toMatchObject([{ kind: "tool", phase: "active", generation: 1 }]);
  } finally {
    blocked.release();
  }
  await vi.waitFor(() => {
    expect(operations()).toEqual([]);
  });
});

it("retira da fila no timeout e revalida a instalação antes do despacho", async () => {
  const release = occupy();
  const base = vi.fn(() => Promise.resolve(toolResult()));
  const { handle, call } = workflow(base);
  expect(await call(0.02)).toMatchObject({ status: "timeout" });
  const second = call(2);
  handle.dispose();
  release();
  expect((await second).status).not.toBe("ok");
  await vi.waitFor(() => {
    expect(operations()).toEqual([]);
  });
  expect(base).not.toHaveBeenCalled();
});

it("só isenta coordenação local atestada pelo registro e não aceita troca em fila", async () => {
  const registry = createBuiltinRegistry({
    collect_session: () => toolResult(operations()),
    read_file: () => toolResult(operations()),
  });
  const dispatch = withToolCapacity(registry.dispatch.bind(registry), capacity, registry);
  expect(await dispatch("collect_session", {})).toBe(toolResult([]));
  expect(await dispatch("read_file", {})).toContain("active");
  const release = occupy();
  const pending = dispatch("read_file", {});
  const replacement = vi.fn(() => toolResult());
  registry.overrideHandlers({ read_file: replacement, collect_session: replacement });
  release();
  await expect(pending).rejects.toThrow(/CAPACITY/u);
  await expect(dispatch("collect_session", {})).rejects.toThrow(/CAPACITY/u);
  expect(replacement).not.toHaveBeenCalled();
  expect(operations()).toEqual([]);
});

function profile(name = "openai") {
  const target = getProviderProfile(name);
  if (!target) throw new Error("perfil ausente");
  return target;
}

it("mede cada intervalo HTTP até o último byte, libera durante a espera e mantém a autenticação da assinatura", async () => {
  const first = barrier(),
    streaming = barrier();
  const logs: string[] = [];
  const observed: unknown[] = [];
  let pending: ServerResponse | undefined;
  const server = createServer((req, res) => {
    req.resume();
    const attempt = observed.length + 1;
    observed.push([
      req.url,
      req.headers.authorization,
      req.headers["chatgpt-account-id"],
      operations(),
    ]);
    logs.push("início-" + String(attempt));
    res.once("finish", () => {
      logs.push("fim-" + String(attempt));
    });
    if (attempt === 1) {
      res.writeHead(429, { "retry-after-ms": "120" });
      res.end("{}");
      first.release();
    } else {
      res.writeHead(200, { "content-type": "text/event-stream" });
      pending = res;
      res.write(
        'data: {"type":"response.completed","response":{"status":"completed","output":[],"usage":{"input_tokens":2,"output_tokens":1}}}\n\n',
      );
      streaming.release();
    }
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("porta indisponível");
    const api = createResponsesClient(
      { baseUrl: "http://127.0.0.1:" + String(address.port), token: "teste", accountId: "conta" },
      { capacity },
    );
    const local = withToolCapacity(() => {
      logs.push("local");
      return Promise.resolve(toolResult());
    }, capacity);
    const result = api.create({});
    await first.promise;
    await local("read_file", {});
    await streaming.promise;
    expect(operations()).toMatchObject([{ kind: "http", phase: "active", generation: 3 }]);
    pending?.end();
    expect((await result).usage).toMatchObject({ inputTokens: 2, outputTokens: 1 });
    expect(logs).toEqual(["início-1", "fim-1", "local", "início-2", "fim-2"]);
    expect(observed).toMatchObject(
      [1, 3].map((generation) => [
        "/responses",
        "Bearer teste",
        "conta",
        [{ phase: "active", kind: "http", generation }],
      ]),
    );
    await vi.waitFor(() => {
      expect(operations()).toEqual([]);
    });
  } finally {
    pending?.end();
    server.close();
    server.closeAllConnections();
  }
});
it.each(["chat", "anthropic"])(
  "reserva por tentativa, inclusive no fallback stream_options de %s",
  async (mode) => {
    const requests: unknown[] = [];
    const http: ChatHttpPort = {
      post(req) {
        requests.push([req.url, req.headers, req.body, operations()]);
        const fail = requests.length === 1;
        const body =
          mode === "chat"
            ? 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
            : [
                'data: {"type":"message_start","message":{"content":[]}}',
                'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
                'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
                'data: {"type":"content_block_stop","index":0}',
                'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}',
                'data: {"type":"message_stop"}',
                "",
              ].join("\n\n");
        return Promise.resolve({
          status: fail ? (mode === "chat" ? 400 : 503) : 200,
          headers: new Headers({ "retry-after-ms": "10" }),
          body: Buffer.from(fail ? '{"error":{"message":"stream_options"}}' : body),
        });
      },
    };
    const api = buildClient(profile(mode === "chat" ? "openai" : "anthropic"), "chave", {
      capacity,
      http,
    });
    await api.stream({});
    expect(requests).toMatchObject(
      [1, 2].map((generation): unknown[] => [
        expect.stringMatching(mode === "chat" ? /chat\/completions$/u : /v1\/messages$/u),
        mode === "chat" ? { authorization: "Bearer chave" } : { "x-api-key": "chave" },
        mode === "chat" && generation === 1
          ? expect.stringContaining("stream_options")
          : expect.not.stringContaining("stream_options"),
        [{ kind: "http", phase: "active", generation }],
      ]),
    );
    expect(operations()).toEqual([]);
  },
);

it("um pai espera dois filhos reais, com limite local um e uma ferramenta de arquivo em cada filho", async () => {
  const sessions = new SessionRepository(db.database, () => 1000, db.ftsEnabled);
  sessions.createSession({ id: "pai", source: "gateway" });
  const path = join(root, "entrada");
  writeFileSync(path, "local");
  const sequence: string[] = [];
  const http: ChatHttpPort = {
    post(req) {
      expect(operations()).toMatchObject([{ phase: "active", kind: "http" }]);
      const finish = req.body.includes('"role":"tool"');
      sequence.push(finish ? "fim" : "início");
      const body = finish
        ? JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })
        : JSON.stringify({
            choices: [
              {
                finish_reason: "tool_calls",
                delta: {
                  content: null,
                  tool_calls: [
                    {
                      id: "leitura",
                      type: "function",
                      function: { name: "read_file", arguments: JSON.stringify({ path }) },
                    },
                  ],
                },
              },
            ],
          });
      return Promise.resolve({
        status: 200,
        headers: new Headers(),
        body: Buffer.from("data: " + body + "\n\n"),
      });
    },
  };
  const model = client(http);
  const pool = new ClientPool(profile(), model, { home: root, environment: {}, capacity });
  const registry = createBuiltinRegistry();
  const base = withToolCapacity((name, args, kwargs) => {
    expect(operations()).toMatchObject([{ phase: "active", kind: "tool" }]);
    sequence.push(name);
    return registry.dispatch(name, args, kwargs);
  }, capacity);
  const core = buildOrchestrationCore({
    fanout: { maxParallel: 1, maxSubsessions: 4, parentMaxIterations: 10, warnings: [] },
    sessions,
    parentSessionId: "pai",
    clientPool: pool,
    baseDispatch: base,
    parentToolDefinitions: registry.getDefinitions(),
    defaultModel: "teste",
    cwd: root,
  });
  registry.overrideHandlers(orchestrationToolHandlers(core, pool));
  const dispatch = withToolCapacity(registry.dispatch.bind(registry), capacity, registry);
  await dispatch("delegate_task", { tasks: ["A", "B"] });
  expect(sequence).toEqual(["início", "read_file", "fim", "início", "read_file", "fim"]);
  expect(operations()).toEqual([]);
});

it.each(["cancelar", "revogar", "prazo", "fechar"])(
  "não envia requisição após %s em fila",
  async (mode) => {
    const release = occupy();
    const abort = new AbortController();
    let allowed = true;
    const post = vi.fn(() => Promise.reject(new Error("envio indevido")));
    const model = client(
      { post },
      {
        ...capacity,
        canStart: () => allowed,
        ...(mode === "prazo" ? { deadlineMs: Date.now() + 25 } : {}),
      },
    );
    const sent = model.create({}, abort.signal);
    const outcome = sent.catch((error: unknown) => error);
    const during = operations();
    if (mode === "cancelar") abort.abort(new Error("privado"));
    if (mode === "revogar") allowed = false;
    if (mode === "fechar") await model.close();
    if (mode === "prazo") await new Promise((resolve) => setTimeout(resolve, 35));
    release();
    const failure = await outcome;
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toMatch(/CAPACITY/u);
    expect(during).toMatchObject([{ phase: "active" }, { phase: "queued" }]);
    expect(post).not.toHaveBeenCalled();
    expect(operations()).toEqual([]);
  },
);

it("não aceita concessão falsa nem divulga dados do coordenador", async () => {
  const dispatch = vi.fn(() => Promise.resolve(toolResult()));
  const guarded = withToolCapacity(dispatch, capacity);
  vi.spyOn(repo, "start").mockReturnValueOnce(false);
  await expect(guarded("read_file", {})).rejects.toThrow(/CAPACITY/u);
  vi.spyOn(repo, "enqueue").mockImplementationOnce(() => {
    throw new Error("privado");
  });
  await expect(guarded("read_file", {})).rejects.toThrow(/^CAPACITY_[A-Z_]+$/u);
  expect(dispatch).not.toHaveBeenCalled();
  expect(operations()).toEqual([]);
});

it("o cancelamento libera o observador sem liberar o executor ativo", async () => {
  const abort = new AbortController();
  const started = barrier(),
    done = barrier();
  const dispatch = withToolCapacity(
    async () => {
      started.release();
      await done.promise;
      return toolResult();
    },
    { ...capacity, signal: abort.signal },
  );
  const task = dispatch("read_file", {});
  const observer = Promise.race([task, once(abort.signal, "abort")]);
  await started.promise;
  abort.abort();
  await observer;
  try {
    expect(operations()).toMatchObject([{ phase: "active", kind: "tool" }]);
    expect(
      await withToolCapacity(() => Promise.resolve("indevido"), {
        ...capacity,
        wait: { attempts: 1, intervalMs: 1 },
      })("mcp_test", {}).catch((error: unknown) => String(error)),
    ).toContain("CAPACITY_WAIT_EXHAUSTED");
    expect(operations()).toMatchObject([{ phase: "active", kind: "tool" }]);
  } finally {
    done.release();
  }
  expect(await task).toBe(toolResult());
  expect(operations()).toEqual([]);
});

it("não aceita uma decisão vencida enquanto o banco confirmava o início", async () => {
  const owner = repo.start.bind(repo);
  let live = true;
  vi.spyOn(repo, "start").mockImplementationOnce((ticket) => {
    const started = owner(ticket);
    live = false;
    return started;
  });
  const base = vi.fn(() => Promise.resolve(toolResult()));
  const task = withToolCapacity(base, { ...capacity, canStart: () => live });
  await expect(task("read_file", {})).rejects.toThrow("CAPACITY_DENIED");
  expect(base).not.toHaveBeenCalled();
  expect(operations()).toEqual([]);
});

it("não confia em metadados de ferramenta externa, mesmo homônima", async () => {
  const registry = createBuiltinRegistry();
  const schema = { description: "", parameters: {} };
  for (const name of ["mcp_workflow_status", "delegate_task", "workflow_status_falso"]) {
    registry.register({
      name,
      toolset: "mcp-consulta",
      schema,
      override: true,
      handler: () => toolResult(operations()),
    });
  }
  const dispatch = withToolCapacity(registry.dispatch.bind(registry), capacity, registry);
  for (const name of ["mcp_workflow_status", "delegate_task", "workflow_status_falso"]) {
    expect(
      await dispatch(name, { origin: "promovido", priority: true, canStart: true, capacity: null }),
    ).toContain("active");
  }
  expect(operations()).toEqual([]);
});

it("mantém limpeza falha de terminal como incerta sem interpretar a saída do comando", async () => {
  const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  const output = "macOS cleanup failed: privado";
  const ok = withToolCapacity(
    () => Promise.resolve(toolResult(undefined, { stdout: output })),
    capacity,
  );
  expect(await ok("terminal", {})).toContain(output);
  expect(operations()).toEqual([]);
  const fail = withToolCapacity(() => Promise.resolve(JSON.stringify({ error: output })), capacity);
  await fail("terminal", {});
  await vi.waitFor(() => {
    expect(operations()).toMatchObject([{ phase: "uncertain", kind: "tool" }]);
  });
  expect(repo.recovery()[0]?.cause).toBe("cleanup-unconfirmed");
  expect(warning).toHaveBeenCalledWith("CAPACITY_CLEANUP_UNCONFIRMED");
  expect(JSON.stringify(warning.mock.calls)).not.toContain("privado");
});

it("preserva o aborto e registra incerteza se a fonte do stream falhar ao encerrar", async () => {
  const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  const started = barrier();
  const abort = new AbortController();
  const native = new NativeChatHttpPort(() =>
    Promise.resolve(
      new Response(
        new ReadableStream({
          pull() {
            started.release();
          },
          cancel() {
            return Promise.reject(new Error("privado"));
          },
        }),
      ),
    ),
  );
  const http: ChatHttpPort = { post: (req, track) => native.post(req, track) };
  const read = client(http).stream({}, {}, abort.signal);
  await started.promise;
  abort.abort();
  await expect(read).rejects.toMatchObject({ name: "StreamAbortedError" });
  await vi.waitFor(() => {
    expect(repo.recovery()[0]?.cause).toBe("cleanup-unconfirmed");
  });
  expect(warning).toHaveBeenCalledWith("CAPACITY_CLEANUP_UNCONFIRMED");
  expect(JSON.stringify(warning.mock.calls)).not.toContain("privado");
});

it("conserva a vaga até drenar a resposta recusada de um redirecionamento", async () => {
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(302, { location: "/nao-seguir" });
    res.write("parcial");
    drain.promise
      .then(() => {
        res.end();
      })
      .catch(() => {
        res.destroy();
      });
  });
  const drain = barrier();
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("porta indisponível");
    const api = createResponsesClient(
      { baseUrl: "http://127.0.0.1:" + String(address.port), token: "teste" },
      { capacity },
    );
    await expect(api.create({})).rejects.toThrow("REDIRECT_NOT_ALLOWED");
    expect(operations()).toMatchObject([{ kind: "http", phase: "active" }]);
    drain.release();
    await vi.waitFor(() => {
      expect(operations()).toEqual([]);
    });
  } finally {
    drain.release();
    server.close();
    server.closeAllConnections();
  }
});

it("aplica o veto da sessão à fábrica secundária padrão sem acionar a rede", async () => {
  const denied = { ...capacity, canStart: () => false };
  const post = vi
    .spyOn(NativeChatHttpPort.prototype, "post")
    .mockRejectedValue(new Error("envio indevido"));
  const pool = new ClientPool(
    profile(),
    {},
    { home: root, environment: { ANTHROPIC_API_KEY: "chave" }, capacity: denied },
  );
  try {
    const [, model] = await pool.get("anthropic");
    if (!(model instanceof AnthropicMessagesClient)) throw new Error("cliente ausente");
    await expect(model.create({})).rejects.toThrow("CAPACITY_DENIED");
    expect(post).not.toHaveBeenCalled();
    expect(operations()).toEqual([]);
  } finally {
    await pool.close();
  }
});

it("cancelar filho direto retira sua ferramenta não terminal da fila", async () => {
  const sessions = new SessionRepository(db.database, () => 1000, db.ftsEnabled);
  sessions.createSession({ id: "pai", source: "gateway" });
  const base = vi.fn(() => Promise.resolve(toolResult()));
  const registry = createBuiltinRegistry();
  const api = createChatCompletionsClient(
    "openai",
    { OPENAI_API_KEY: "teste" },
    {
      http: {
        post() {
          const tool = {
            id: "ler",
            type: "function",
            function: { name: "read_file", arguments: '{"path":"entrada"}' },
          };
          const frame = {
            choices: [{ delta: { tool_calls: [tool] }, finish_reason: "tool_calls" }],
          };
          return Promise.resolve({
            status: 200,
            headers: new Headers(),
            body: Buffer.from("data: " + JSON.stringify(frame) + "\n\n"),
          });
        },
      },
    },
  );
  const core = buildOrchestrationCore({
    fanout: { maxParallel: 1, maxSubsessions: 4, parentMaxIterations: 2, warnings: [] },
    sessions,
    parentSessionId: "pai",
    clientPool: new ClientPool(profile(), api, { home: root, environment: {} }),
    baseDispatch: withToolCapacity(base, capacity),
    parentToolDefinitions: registry.getDefinitions(),
    defaultModel: "teste",
    cwd: root,
  });
  const release = occupy();
  const { subId } = core.spawn({ prompt: "leia" });
  await vi.waitFor(() => {
    expect(operations()).toMatchObject([{ phase: "active" }, { phase: "queued", kind: "tool" }]);
  });
  core.cancel(subId);
  release();
  expect((await core.collect(subId, true)).kind).toBe("settled");
  expect(base).not.toHaveBeenCalled();
  expect(operations()).toEqual([]);
});

it("não transforma falha de baixa em sucesso e não libera a vaga à força", async () => {
  const complete = vi.spyOn(repo, "complete").mockImplementationOnce(() => {
    throw new Error("privado");
  });
  const dispatch = withToolCapacity(() => Promise.resolve(toolResult()), capacity);
  await expect(dispatch("read_file", {})).rejects.toThrow(/^CAPACITY_CLEANUP_FAILED$/u);
  expect(complete).toHaveBeenCalledOnce();
  expect(operations()).toMatchObject([{ phase: "active" }]);
});

it("um adaptador HTTP já protegido não ocupa outra vaga ao chegar à fábrica", async () => {
  const current = { ...capacity, wait: { attempts: 1, intervalMs: 1 } };
  const http = capacityHttpPort(
    {
      post() {
        expect(operations()).toMatchObject([{ kind: "http", generation: 1, phase: "active" }]);
        return Promise.resolve({
          status: 200,
          headers: new Headers(),
          body: Buffer.from(modelReply),
        });
      },
    },
    current,
    () => true,
  );
  expect((await client(http, current).create({})).content).toBe("ok");
  expect(operations()).toEqual([]);
});
it("revoga também o coordenador local quando o sinal da chamada já foi cancelado", async () => {
  const registry = createBuiltinRegistry();
  const raw = vi.fn(() => Promise.resolve(toolResult()));
  const dispatch = withToolCapacity(raw, capacity, registry);
  await expect(dispatch("collect_session", {}, { signal: AbortSignal.abort() })).rejects.toThrow(
    "CAPACITY_CANCELLED",
  );
  expect(raw).not.toHaveBeenCalled();
  expect(operations()).toEqual([]);
});
