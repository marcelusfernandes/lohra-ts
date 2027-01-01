import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { barrier, loopback, profile } from "./fixtures/capacidade-entre-sessoes/http.js";

import { AuxClient } from "../src/agent/auxiliary.js";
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
import { CODEX_PROVIDER, getProviderProfile } from "../src/providers/index.js";
import {
  ChatCompletionsClient,
  ChatCompletionsTransport,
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
  } finally {
    finish.release();
    await result;
    await server.close();
    f.close();
  }
  expect(database?.open).toBe(false);
  await expect(result).resolves.toMatchObject({ code: 0 });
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
    const deadline = expect(result).rejects.toThrow(/deadline/u);
    await vi.advanceTimersByTimeAsync(30_000);
    await deadline;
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
