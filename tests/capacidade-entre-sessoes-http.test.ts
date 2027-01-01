import { createHash } from "node:crypto";
import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { barrier, loopback, profile } from "./fixtures/capacidade-entre-sessoes/http.js";

import { AuxClient } from "../src/agent/auxiliary.js";
import { runChat } from "../src/commands/chat.js";
import { CommandShutdown } from "../src/commands/command-shutdown.js";
import { ClientPool } from "../src/agent/client-pool.js";
import { ChatCompletionsModel } from "../src/conversation/chat-completions-model.js";
import { createVisionAnalyzeHandler } from "../src/media/handlers.js";
import {
  localCapacity,
  runCapacityAction,
  type CapacityContext,
} from "../src/orchestration/capacity-action.js";
import { CapacityRepository } from "../src/state/capacity-repository.js";
import { CODEX_PROVIDER, getProviderProfile, registerProvider } from "../src/providers/index.js";
import {
  ChatCompletionsClient,
  ChatCompletionsTransport,
  NativeChatHttpPort,
  buildClient,
  createResponsesClient,
  type ChatHttpPort,
} from "../src/transports/index.js";

const ordinaryReply = JSON.stringify({
  choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 3, completion_tokens: 2 },
});

const redirectPaths = {
  assinatura: "/responses",
  chat: "/chat/completions",
  anthropic: "/v1/messages",
  pool: "/chat/completions",
  visão: "/chat/completions",
  título: "/chat/completions",
  resumo: "/chat/completions",
};

type Entry = keyof typeof redirectPaths;

function provider(name: "openai" | "anthropic", baseUrl: string) {
  const found = getProviderProfile(name);
  if (!found) throw new Error("perfil ausente");
  return { ...found, baseUrl };
}

async function entries(
  entry: Entry,
  http: ChatHttpPort,
  capacity: CapacityContext,
  url: string,
  home: string,
) {
  const options = { http, capacity };
  const openai = provider("openai", url);
  const primary = buildClient(openai, "chave-local", options);
  if (entry === "assinatura")
    return createResponsesClient({ baseUrl: url, token: "token-local" }, options).create({});
  if (entry === "anthropic")
    return buildClient(provider("anthropic", url), "chave-local", options).create({});
  if (entry === "pool") {
    const pool = new ClientPool(
      CODEX_PROVIDER,
      {},
      {
        home,
        environment: { OPENAI_API_KEY: "chave-local" },
        build: (_profile, key) => buildClient(openai, key, options),
      },
    );
    try {
      const [, client] = await pool.get("openai");
      if (!(client instanceof ChatCompletionsClient)) throw new Error("cliente secundário ausente");
      return await client.create({});
    } finally {
      await pool.close();
    }
  }
  if (entry === "visão") {
    // Passe a capacidade por chamada, como vision_analyze faz no registro.
    const visionClient = buildClient(openai, "chave-local", { http });
    if (!(visionClient instanceof ChatCompletionsClient)) throw new Error("cliente incompatível");
    const vision = createVisionAnalyzeHandler({
      runner: new ChatCompletionsModel(visionClient, false),
      model: "modelo-local",
      localRoot: home,
    });
    return vision({ url: "data:image/png;base64,iVBORw0KGgo=" }, { [localCapacity]: capacity });
  }
  if (entry === "chat") return primary.create({});
  const aux = new AuxClient({
    client: primary,
    transport: new ChatCompletionsTransport(),
    chosenModel: "modelo-local",
    defaultAuxModel: "aux-local",
  }).auxTelemetry();
  return entry === "título" ? aux.title("título") : aux.summarize("resumo");
}

it.each(Object.entries(redirectPaths) as [Entry, string][])(
  "%s preserva uma vaga enquanto a resposta recusada continua aberta",
  async (entry, path) => {
    const f = profile();
    const finish = barrier();
    const paths: string[] = [];
    let originalFinished = false;
    const server = await loopback((req, res) => {
      paths.push(req.url ?? "");
      req.resume();
      if (paths.length === 1) {
        res.on("finish", () => {
          originalFinished = true;
        });
        res.writeHead(302, { location: "/proibido" });
        res.write("resposta parcial");
        void finish.promise.then(() => res.end());
      } else {
        res.end(ordinaryReply);
      }
    });
    const complete = vi.spyOn(f.repo, "complete");
    try {
      const first = entries(entry, f.recovery.http(), f.context, server.url, f.options.home);
      if (entry === "visão") await expect(first).resolves.toContain("REDIRECT_NOT_ALLOWED");
      else await expect(first).rejects.toThrow("REDIRECT_NOT_ALLOWED");
      expect(paths).toEqual([path]);
      expect(originalFinished).toBe(false);
      expect(f.phases()).toEqual(["active"]);
      expect(complete).not.toHaveBeenCalled();

      const second = buildClient(provider("openai", server.url), "chave-local", {
        http: f.recovery.http(),
        capacity: { ...f.context, origin: "outra-sessao" },
      }).create({});
      try {
        await vi.waitFor(() => {
          expect(f.phases()).toEqual(["active", "queued"]);
        });
        expect(paths).toEqual([path]);
      } finally {
        finish.release();
        await expect(second).resolves.toMatchObject({ content: "ok" });
      }
      await vi.waitFor(() => {
        expect(f.phases()).toEqual([]);
      });
      expect(paths).toEqual([path, "/chat/completions"]);
      expect(originalFinished).toBe(true);
      expect(complete).toHaveBeenCalledTimes(2);
      expect(complete.mock.results.map((result) => result.value === true)).toEqual([true, true]);
    } finally {
      finish.release();
      await server.close();
      f.close();
    }
  },
);

it("o encerramento aguarda o fim físico e a baixa na conexão do chat", async () => {
  const f = profile();
  const finish = barrier();
  const closing = barrier();
  const server = await loopback((req, res) => {
    req.resume();
    res.writeHead(302, { location: "/proibido" });
    res.write("resposta parcial");
    void finish.promise.then(() => res.end());
  });
  let database: ReturnType<typeof f.recovery.open>["database"] | undefined;
  const { shutdown } = f.recovery;
  const result = f.recovery.run(async (_options, recovery) => {
    database = recovery.open("raiz").database;
    const repo = new CapacityRepository(database, 1);
    const capacity = { ...f.context, repo, trackSettlement: shutdown.trackCapacity };
    const client = createResponsesClient(
      { baseUrl: server.url, token: "token-local" },
      { http: recovery.http(), capacity },
    );
    shutdown.defer("vision", async () => {
      await client.close();
      closing.release();
    });
    await expect(client.create({})).rejects.toThrow("REDIRECT_NOT_ALLOWED");
    return { code: 0, stdout: "ok", stderr: "" };
  });
  try {
    await closing.promise;
    await setImmediate();
    expect(database?.open).toBe(true);
    expect(f.phases()).toEqual(["active"]);
    finish.release();
    await expect(result).resolves.toMatchObject({ code: 0 });
    expect(f.phases()).toEqual([]);
    expect(database?.open).toBe(false);
  } finally {
    finish.release();
    await Promise.allSettled([result]);
    await server.close();
    f.close();
  }
});

it.each([false, true])(
  "preserva falhas simultâneas no encerramento, saída pública = %s",
  async (publicErrors) => {
    const f = profile();
    const shutdown = new CommandShutdown(publicErrors);
    const capacity = { ...f.context, trackSettlement: shutdown.trackCapacity };
    const primary = new Error("operação privada");
    const pool = new Error("fechamento privado");
    const cleanup = new Error("corpo privado");
    const close = vi.fn(() => f.phases());
    shutdown.defer("pool", () => {
      throw pool;
    });
    shutdown.defer("database", () => {
      close();
    });
    try {
      const run = shutdown.run(
        () =>
          runCapacityAction(capacity, "http", (track) => {
            track(Promise.reject(cleanup));
            return Promise.reject(primary);
          }),
        () => "fim",
      );
      if (publicErrors) {
        await expect(run).rejects.toThrow(/operation.*pool.*capacity/u);
        await expect(run).rejects.not.toThrow(/privad/u);
      } else {
        await expect(run).rejects.toMatchObject({
          cause: primary,
          errors: [
            primary,
            pool,
            expect.objectContaining({ message: "CAPACITY_CLEANUP_UNCONFIRMED" }),
          ],
        });
      }
      expect(close.mock.results).toEqual([{ type: "return", value: ["uncertain"] }]);
    } finally {
      f.close();
    }
  },
);

it("o prazo do encerramento não libera posse nem fecha o banco antes da baixa", async () => {
  const f = profile();
  const finish = barrier();
  const shutdown = new CommandShutdown();
  const capacity = { ...f.context, trackSettlement: shutdown.trackCapacity };
  const release = vi.fn();
  const database = vi.fn();
  shutdown.defer("release", release);
  shutdown.defer("database", database);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const result = shutdown.run(
      () =>
        runCapacityAction(capacity, "http", (track) => {
          track(finish.promise);
          return Promise.resolve("resposta");
        }),
      (value) => value,
    );
    const deadline = result.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await deadline;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("deadline");
    expect(shutdown.diagnostic).toContain("capacity");
    expect(f.phases()).toEqual(["active"]);
    expect(release).not.toHaveBeenCalled();
    expect(database).not.toHaveBeenCalled();
    finish.release();
    await setImmediate();
    expect(f.phases()).toEqual([]);
    expect(release).toHaveBeenCalledOnce();
    expect(database).toHaveBeenCalledOnce();
  } finally {
    finish.release();
    await setImmediate();
    vi.useRealTimers();
    f.close();
  }
});

it("preserva a falha anterior ao envio quando a escrita da baixa também falha", async () => {
  const f = profile();
  const shutdown = new CommandShutdown();
  const original = new Error("UNSUPPORTED_PROTOCOL");
  const complete = vi.spyOn(f.repo, "complete").mockImplementationOnce(() => {
    throw new Error("banco privado");
  });
  try {
    const run = shutdown.run(
      () =>
        runCapacityAction({ ...f.context, trackSettlement: shutdown.trackCapacity }, "http", () =>
          Promise.reject(original),
        ),
      () => "fim",
    );
    await expect(run).rejects.toMatchObject({
      cause: original,
      errors: [original, expect.objectContaining({ message: "CAPACITY_CLEANUP_FAILED" })],
    });
    expect(complete).toHaveBeenCalledOnce();
    expect(f.phases()).toEqual(["active"]);
  } finally {
    f.close();
  }
});

it.each([true, false])(
  "interrompe uma resposta parcial e aguarda confirmação do leitor (%s)",
  async (confirm) => {
    const f = profile();
    const partial = barrier();
    const release = barrier();
    const closed = barrier();
    const abort = new AbortController();
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    let sends = 0;
    const delta = {
      choices: [{ delta: { content: "já recebido" }, index: 0, finish_reason: null }],
    };
    const server = await loopback((req, res) => {
      req.resume();
      sends++;
      if (sends !== 1) {
        res.end(ordinaryReply);
        return;
      }
      res.on("close", closed.release);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: " + JSON.stringify(delta) + "\n\n");
    });
    // Modele uma fonte que ainda drena a conexão local após o leitor concluir o cancelamento.
    const bodyPort = new NativeChatHttpPort(async (url, init) => {
      const upstream = await fetch(url, { ...init, signal: null });
      const reader = (upstream.body as ReadableStream<Uint8Array> | null)?.getReader();
      if (!reader) throw new Error("servidor sem corpo");
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const chunk = await reader.read();
          if (chunk.done) controller.close();
          else {
            controller.enqueue(chunk.value);
            partial.release();
          }
        },
        async cancel() {
          await release.promise;
          await reader.cancel();
          await closed.promise;
          if (!confirm) throw new Error("detalhe privado da fonte");
        },
      });
      return new Response(body, { status: upstream.status, headers: upstream.headers });
    });
    const post = bodyPort.post.bind(bodyPort);
    const injected = vi.spyOn(NativeChatHttpPort.prototype, "post").mockImplementationOnce(post);
    const openai = provider("openai", server.url);
    const client = buildClient(openai, "chave-local", {
      http: f.recovery.http(),
      capacity: f.context,
    });
    if (!(client instanceof ChatCompletionsClient)) throw new Error("cliente incompatível");
    const observed: string[] = [];
    try {
      const result = client.stream(
        {},
        {
          onText: (text) => {
            observed.push(text);
          },
        },
        abort.signal,
      );
      await partial.promise;
      abort.abort();
      await expect(result).rejects.toMatchObject({ name: "StreamAbortedError" });
      expect(observed).toEqual(["já recebido"]);
      expect(f.phases()).toEqual(["active"]);
      expect(sends).toBe(1);

      release.release();
      await closed.promise;
      await vi.waitFor(() => {
        expect(f.phases()).toEqual(confirm ? [] : ["uncertain"]);
      });
      if (!confirm) {
        await expect(
          client.create({}, undefined, {
            ...f.context,
            wait: { attempts: 3, intervalMs: 5 },
          }),
        ).rejects.toThrow("CAPACITY_WAIT_EXHAUSTED");
        expect(sends).toBe(1);
        expect(warning).toHaveBeenCalledWith("CAPACITY_CLEANUP_UNCONFIRMED");
        expect(JSON.stringify(warning.mock.calls)).not.toContain("detalhe privado");
      }
    } finally {
      release.release();
      injected.mockRestore();
      warning.mockRestore();
      await server.close();
      f.close();
    }
  },
);

it.each([false, true])("repete a rota uma vez e preserva o uso, com teto = %s", async (enabled) => {
  const f = profile();
  const requests: { url: string; retry: string; phases: string[] }[] = [];
  const server = await loopback((req, res) => {
    req.resume();
    requests.push({
      url: req.url ?? "",
      retry: String(req.headers["x-stainless-retry-count"]),
      phases: f.phases(),
    });
    if (requests.length === 1) res.writeHead(503, { "retry-after-ms": "1" }).end();
    else res.end(ordinaryReply);
  });
  const complete = vi.spyOn(f.repo, "complete");
  try {
    const client = buildClient(provider("openai", server.url), "chave-local", {
      http: f.recovery.http(),
      ...(enabled ? { capacity: f.context } : {}),
    });
    await expect(client.create({})).resolves.toMatchObject({
      content: "ok",
      usage: { inputTokens: 3, outputTokens: 2 },
    });
    await vi.waitFor(() => {
      expect(f.phases()).toEqual([]);
    });
    expect(requests).toEqual(
      ["0", "1"].map((retry) => ({
        url: "/chat/completions",
        retry,
        phases: enabled ? ["active"] : [],
      })),
    );
    expect(complete).toHaveBeenCalledTimes(enabled ? 2 : 0);
  } finally {
    await server.close();
    f.close();
  }
});

it("o chat sem teto veta a retentativa se o contrato mudar antes de enviar", async () => {
  const f = profile();
  const path = join(f.options.cwd, "contrato.json");
  const artifact = "entrega.txt";
  const sha256 = createHash("sha256").update("ok").digest("hex");
  const contract = JSON.stringify({ artifact, sha256 });
  writeFileSync(path, contract);
  const posts: string[] = [];
  const server = await loopback((req, res) => {
    req.resume();
    if (req.method !== "POST") {
      res.end('{"models":[]}');
      return;
    }
    posts.push(req.url ?? "");
    if (posts.length === 1) {
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                tool_calls: [
                  {
                    id: "write",
                    type: "function",
                    function: {
                      name: "write_file",
                      arguments: JSON.stringify({ path: artifact, content: "ok" }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 3, completion_tokens: 2 },
        }),
      );
    } else if (posts.length === 2) {
      res.writeHead(400).end("{}");
    } else {
      writeFileSync(path, contract + " ");
      res.writeHead(503, { "retry-after-ms": "1" }).end();
    }
  });
  try {
    const options = {
      ...f.options,
      environment: {
        ...f.options.environment,
        LOHRA_PROVIDER_BASE_URL: server.url,
        LOHRA_OLLAMA_CONNECT_URL: server.url + "/tags",
      },
      flags: new Map<string, string | true>([
        ["--provider", "ollama"],
        ["--model", "local"],
        ["--json", true],
        ["--verify", "contrato.json"],
      ]),
    };
    const initial = await runChat(options);
    expect(initial.code, initial.stderr).toBe(1);
    const first = JSON.parse(initial.stdout) as {
      session_id: string;
      recovery: { status: string };
    };
    expect(first.recovery.status).toBe("pending");
    const before = statSync(join(f.options.cwd, artifact), { bigint: true });
    const flags = new Map(options.flags).set("--session", first.session_id);
    const resumed = await runChat({ ...options, flags, input: "continue" });
    expect(resumed.code).toBe(1);
    expect(JSON.parse(resumed.stdout)).toMatchObject({
      error: "CHAT_VERIFY_RECOVERY_MISMATCH",
      recovery: first.recovery,
    });
    expect(posts).toEqual(Array.from({ length: 3 }, () => "/chat/completions"));
    expect(f.phases()).toEqual([]);
    expect(statSync(join(f.options.cwd, artifact), { bigint: true })).toMatchObject({
      ino: before.ino,
      mtimeNs: before.mtimeNs,
    });
  } finally {
    await server.close();
    f.close();
  }
});

it("a fábrica padrão do pool aplica a mesma espera ao cliente secundário", async () => {
  const f = profile();
  const finish = barrier();
  const server = await loopback((req, res) => {
    req.resume();
    res.writeHead(302, { location: "/proibido" });
    res.write("resposta parcial");
    void finish.promise.then(() => res.end());
  });
  const standard = provider("openai", server.url);
  const original = getProviderProfile("openai");
  if (!original) throw new Error("perfil ausente");
  registerProvider(standard);
  const parent = buildClient(standard, "chave-local");
  const pool = new ClientPool(CODEX_PROVIDER, parent, {
    home: f.options.home,
    environment: { OPENAI_API_KEY: "chave-local" },
    capacity: f.context,
  });
  try {
    const [, client] = await pool.get("openai");
    expect(client).not.toBe(parent);
    if (!(client instanceof ChatCompletionsClient)) throw new Error("cliente secundário ausente");
    await expect(client.create({})).rejects.toThrow("REDIRECT_NOT_ALLOWED");
    expect(f.phases()).toEqual(["active"]);
    finish.release();
    await vi.waitFor(() => {
      expect(f.phases()).toEqual([]);
    });
  } finally {
    registerProvider(original);
    finish.release();
    await pool.close();
    await parent.close();
    await server.close();
    f.close();
  }
});

it.each([false, true])(
  "cancela antes do envio sem ação incerta, com teto = %s",
  async (enabled) => {
    const f = profile();
    const sends = vi.fn();
    const server = await loopback((req, res) => {
      req.resume();
      sends();
      res.end(ordinaryReply);
    });
    const signal = AbortSignal.abort(new Error("cancelado localmente"));
    try {
      const client = buildClient(provider("openai", server.url), "chave-local", {
        http: f.recovery.http(),
        ...(enabled ? { capacity: f.context } : {}),
      });
      await expect(client.create({}, signal)).rejects.toMatchObject({
        name: enabled ? "AbortError" : "StreamAbortedError",
      });
      expect(sends).not.toHaveBeenCalled();
      expect(f.phases()).toEqual([]);
    } finally {
      await server.close();
      f.close();
    }
  },
);

it.each(["público", "privado", "sem observador"] as const)(
  "conserva a rejeição física quando a retenção no banco também falha (%s)",
  async (mode) => {
    const f = profile();
    const shutdown = new CommandShutdown(mode === "público");
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const uncertain = vi.spyOn(f.repo, "uncertain").mockImplementationOnce(() => {
      throw new Error("falha privada do banco");
    });
    const release = vi.fn();
    const database = vi.fn();
    shutdown.defer("release", release);
    shutdown.defer("database", database);
    const logical = new Error("operação privada");
    const context = {
      ...f.context,
      ...(mode === "sem observador" ? {} : { trackSettlement: shutdown.trackCapacity }),
    };
    try {
      const run = shutdown.run(
        () =>
          runCapacityAction(context, "http", (track) => {
            track(Promise.reject(new Error("confirmação privada")));
            return Promise.reject(logical);
          }),
        () => "fim",
      );
      if (mode === "público") {
        await expect(run).rejects.toThrow(
          "shutdown failed (operation, capacity, CAPACITY_CLEANUP_UNCONFIRMED, CAPACITY_CLEANUP_FAILED)",
        );
        await expect(run).rejects.not.toThrow(/privad/u);
      } else if (mode === "privado") {
        await expect(run).rejects.toMatchObject({
          cause: logical,
          errors: [
            logical,
            expect.objectContaining({ message: "CAPACITY_CLEANUP_UNCONFIRMED" }),
            expect.objectContaining({ message: "CAPACITY_CLEANUP_FAILED" }),
          ],
        });
      } else {
        await expect(run).rejects.toBe(logical);
        expect(warning.mock.calls).toEqual([
          ["CAPACITY_CLEANUP_UNCONFIRMED"],
          ["CAPACITY_CLEANUP_FAILED"],
        ]);
      }
      expect(uncertain).toHaveBeenCalledOnce();
      expect(uncertain).toHaveBeenCalledBefore(release);
      expect(release).toHaveBeenCalledBefore(database);
      expect(f.phases()).toEqual(["active"]);
    } finally {
      warning.mockRestore();
      f.close();
    }
  },
);

it.each(["público", "privado", "sem observador"] as const)(
  "conserva o veto durante a fila e informa a falha da retirada (%s)",
  async (mode) => {
    const f = profile();
    const shutdown = new CommandShutdown(mode === "público");
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    vi.spyOn(f.repo, "reserve").mockReturnValue(false);
    const cancel = vi.spyOn(f.repo, "cancelQueued").mockImplementationOnce(() => {
      throw new Error("fila privada");
    });
    const send = vi.fn(() => Promise.resolve("envio indevido"));
    const released = vi.fn();
    shutdown.defer("release", released);
    const canStart = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const context = {
      ...f.context,
      canStart,
      wait: { attempts: 2, intervalMs: 1 },
      ...(mode === "sem observador" ? {} : { trackSettlement: shutdown.trackCapacity }),
    };
    let logical: unknown;
    try {
      const run = shutdown.run(
        () =>
          runCapacityAction(context, "http", send).catch((error: unknown) => {
            logical = error;
            throw error;
          }),
        () => "fim",
      );
      if (mode === "público")
        await expect(run).rejects.toThrow(
          "shutdown failed (operation, capacity, CAPACITY_CLEANUP_FAILED)",
        );
      else if (mode === "privado")
        await expect(run).rejects.toMatchObject({
          errors: [
            expect.objectContaining({ message: "CAPACITY_DENIED" }),
            expect.objectContaining({ message: "CAPACITY_CLEANUP_FAILED" }),
          ],
        });
      else {
        await expect(run).rejects.toThrow("CAPACITY_DENIED");
        expect(warning.mock.calls).toEqual([["CAPACITY_CLEANUP_FAILED"]]);
      }
      expect(logical).toMatchObject({ message: "CAPACITY_DENIED" });
      expect(send).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledBefore(released);
      expect(f.phases()).toEqual(["queued"]);
    } finally {
      warning.mockRestore();
      f.close();
    }
  },
);

it("classifica uma rejeição arbitrária da etapa como falha genérica, sem confiar em texto", async () => {
  const shutdown = new CommandShutdown();
  const impostor = new Error("CAPACITY_CLEANUP_UNCONFIRMED", {
    cause: new Error("segredo arbitrário"),
  });
  const run = shutdown.run(
    () => {
      shutdown.trackCapacity(Promise.reject(impostor));
      return Promise.resolve("fim");
    },
    (value) => value,
  );
  await expect(run).rejects.toMatchObject({ message: "CAPACITY_CLEANUP_FAILED" });
  await expect(run).rejects.not.toBe(impostor);
  expect(shutdown.diagnostic).toBe("shutdown failed (capacity, CAPACITY_CLEANUP_FAILED)");
});
