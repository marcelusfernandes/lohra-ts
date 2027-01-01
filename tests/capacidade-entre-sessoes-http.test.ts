import { expect, it, vi } from "vitest";
import { barrier, loopback, profile } from "./fixtures/capacidade-entre-sessoes/http.js";

import { AuxClient } from "../src/agent/auxiliary.js";
import { ClientPool } from "../src/agent/client-pool.js";
import { ChatCompletionsModel } from "../src/conversation/chat-completions-model.js";
import { createVisionAnalyzeHandler } from "../src/media/handlers.js";
import { localCapacity, type CapacityContext } from "../src/orchestration/capacity-action.js";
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
