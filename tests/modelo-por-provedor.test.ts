import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ClientPool, configureFor } from "../src/agent/client-pool.js";
import { runCli } from "../src/cli.js";
import { runDashboard } from "../src/commands/dashboard.js";
import * as gateway from "../src/gateway/ws/connection.js";
import { configuredModel } from "../src/onboarding/provider-selection.js";
import { createChildRunner } from "../src/orchestration/child-runner.js";
import { preferredModel } from "../src/providers/default-model.js";
import { CODEX_PROVIDER, getProviderProfile } from "../src/providers/registry.js";
import { openStateDatabase, SessionRepository } from "../src/state/index.js";
import { buildClient, NativeChatHttpPort } from "../src/transports/index.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(route: "api" | "subscription" | "no-login" = "api") {
  const root = mkdtempSync(join(tmpdir(), "lohra-1034-"));
  roots.push(root);
  const home = join(root, "lohra");
  const codexHome = join(root, "codex");
  mkdirSync(home);
  mkdirSync(codexHome);
  if (route !== "api") {
    writeFileSync(
      join(home, "auth.json"),
      JSON.stringify({ openai: { auth_mode: "subscription", acknowledged_tos_risk: true } }),
    );
    writeFileSync(join(codexHome, "config.toml"), 'model = "do-codex"\n');
    if (route === "subscription") {
      const payload = Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 3600 })).toString(
        "base64url",
      );
      writeFileSync(
        join(codexHome, "auth.json"),
        JSON.stringify({ tokens: { access_token: `teste.${payload}.teste` } }),
      );
    }
  }
  return { HOME: root, LOHRA_HOME: home, CODEX_HOME: codexHome };
}

async function cli(
  environment: ReturnType<typeof fixture> & Record<string, string>,
  ...args: string[]
) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(args, {
    environment,
    cwd: environment.HOME,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    probeOllama: () => Promise.resolve(false),
  });
  return { code, stdout, stderr };
}

describe("modelo por provedor no CLI", () => {
  it("converte os separadores do nome canônico e descarta só escolhas em branco", () => {
    const profile = { name: "rota.local-v2" };
    const env = { LOHRA_MODEL_ROTA_LOCAL_V2: "  escolhido  " };
    expect(preferredModel(profile, env, "")).toBe("escolhido");
    expect(preferredModel(profile, env, "explícito")).toBe("explícito");
    expect(preferredModel(profile, {})).toBeUndefined();
  });

  it("lê o .env da base com perfil ativo e respeita processo, alias e --model", async () => {
    const env = fixture();
    writeFileSync(
      join(env.LOHRA_HOME, ".env"),
      'LOHRA_MODEL_OPENROUTER="  da-base  "\nLOHRA_MODEL_OR=errado\n',
    );
    const args = ["chat", "--json", "--profile", "trabalho", "--provider", "OR", "oi"];
    // Sem credencial, o envelope identifica o modelo antes de qualquer acesso à rede.
    const fromFile = await cli(env, ...args);
    expect(fromFile.code).toBe(2);
    expect(fromFile.stderr).toContain("Missing credentials");
    expect(JSON.parse(fromFile.stdout)).toMatchObject({ model: "da-base", api_calls: 0 });
    const overrides = { ...env, LOHRA_MODEL_OPENROUTER: " do-processo " };
    expect(JSON.parse((await cli(overrides, ...args, "--model", "  ")).stdout)).toMatchObject({
      model: "do-processo",
    });
    expect(
      JSON.parse((await cli(overrides, ...args, "--model", "da-chamada")).stdout),
    ).toMatchObject({ model: "da-chamada" });
  });

  it.each(["api", "subscription"] as const)(
    "envia ao transporte o modelo da rota detectada %s",
    async (route) => {
      const post = vi
        .spyOn(NativeChatHttpPort.prototype, "post")
        .mockRejectedValue(new Error("sem rede"));
      const env = {
        ...fixture(route),
        OPENROUTER_API_KEY: "teste",
        LOHRA_MODEL_OPENAI: "outra-rota",
        LOHRA_MODEL_OPENROUTER: "familia/modelo",
        LOHRA_MODEL_OPENAI_CODEX: "assinatura",
      };
      const args = ["chat", "--json", "--no-tools", "oi"];
      const result = await cli(env, ...args);
      const model = route === "api" ? "familia/modelo" : "assinatura";
      expect(JSON.parse(post.mock.calls[0]?.[0].body ?? "{}")).toMatchObject({ model });
      expect(JSON.parse(result.stdout)).toMatchObject({ model });
      post.mockClear();
      await cli(env, ...args, "--model", "da-chamada");
      expect(JSON.parse(post.mock.calls[0]?.[0].body ?? "{}")).toMatchObject({
        model: "da-chamada",
      });
    },
  );

  it.each(["", "   "])(
    "com preferência %j preserva o padrão da rota e ignora LOHRA_MODEL no chat",
    async (value) => {
      const env = {
        ...fixture(),
        LOHRA_MODEL: "legado",
        LOHRA_MODEL_OPENAI: value,
        LOHRA_MODEL_OPENROUTER: "outra-rota",
      };
      const result = await cli(env, "chat", "--json", "--provider", "oai", "oi");
      expect(JSON.parse(result.stdout)).toMatchObject({
        model: getProviderProfile("openai")?.fallbackModels[0],
      });
    },
  );

  it("mantém o erro de login e identifica o modelo da assinatura", async () => {
    const env = { ...fixture("no-login"), LOHRA_MODEL_OPENAI_CODEX: "assinatura" };
    const result = await cli(env, "chat", "--json", "oi");
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("not logged in");
    expect(JSON.parse(result.stdout)).toMatchObject({ model: "assinatura", api_calls: 0 });
  });
});

describe("dashboard, delegações e onboarding", () => {
  it.each([
    { model: "  ", tier: undefined, expected: "preferido" },
    { model: "\t ", tier: "execucao", expected: "execucao" },
    { model: "escolhido", tier: "execucao", expected: "escolhido" },
  ])("delega sem provedor com modelo $model e tier $tier", async ({ model, tier, expected }) => {
    const env = { ...fixture(), LOHRA_MODEL_OPENAI: "preferido" };
    const profile = getProviderProfile("openai");
    if (profile === null) throw new Error("perfil ausente");
    const client = buildClient(profile, "teste");
    const pool = new ClientPool(profile, client, { home: env.LOHRA_HOME, environment: env });
    const post = vi.spyOn(NativeChatHttpPort.prototype, "post").mockResolvedValue({
      status: 200,
      headers: new Headers({ "content-type": "text/event-stream" }),
      body: new TextEncoder().encode(
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
      ),
    });
    const connection = openStateDatabase(join(env.LOHRA_HOME, "state.db"));
    try {
      const sessions = new SessionRepository(
        connection.database,
        () => 1000,
        connection.ftsEnabled,
      );
      sessions.createSession({ id: "pai", source: "gateway" });
      const run = createChildRunner({
        sessions,
        parentSessionId: "pai",
        clientPool: pool,
        baseDispatch: () => Promise.resolve(""),
        parentToolDefinitions: [],
        defaultModel: pool.fallbackModel(profile) ?? "inesperado",
        cwd: env.HOME,
        idSource: () => "teste",
        clock: () => 1000,
        childMaxIterations: 2,
        ...(tier === undefined
          ? {}
          : {
              tiers: () => ({ execution: "small" as const, small: { model: tier, effort: "low" } }),
            }),
      });
      const result = await run(
        "filho",
        { prompt: "oi", model, effort: "high" },
        "sistema",
        () => [],
        new AbortController().signal,
      );
      expect(result).toMatchObject({ status: "complete", provider: "openai", model: expected });
      expect(JSON.parse(post.mock.calls[0]?.[0].body ?? "{}")).toMatchObject({
        model: expected,
        reasoning_effort: "high",
      });
    } finally {
      connection.close();
      await pool.close();
      await client.close();
    }
  });

  it.each([
    ["  local  ", "local"],
    ["", "primeiro"],
  ])("sugere %j na detecção local do init", async (value, expected) => {
    let stdout = "";
    const code = await runCli(["init", "--no-input"], {
      environment: { ...fixture(), LOHRA_MODEL_OLLAMA: value, LOHRA_MODEL: "legado" },
      stdout: (text) => {
        stdout += text;
      },
      stderr: () => undefined,
      probeOllama: () =>
        Promise.resolve({
          alive: true,
          models: ["primeiro", "local"],
          detail: "",
          url: "http://localhost",
        }),
    });
    expect(code).toBe(0);
    expect(stdout).toContain(`ready — provider ollama (local, keyless), model ${expected}.`);
  });

  it.each(["openrouter", "openai-codex"])(
    "entrega o modelo de %s à sessão do dashboard",
    async (provider) => {
      const env = fixture(provider === "openrouter" ? "api" : "subscription");
      const upgrade = vi.spyOn(gateway, "createGatewayUpgradeHandler");
      const code = await runDashboard({
        flags: new Map<string, string>(provider === "openrouter" ? [["--provider", "or"]] : []),
        environment: {
          ...env,
          OPENROUTER_API_KEY: "teste",
          LOHRA_MODEL_OPENROUTER: "api",
          LOHRA_MODEL_OPENAI_CODEX: "assinatura",
        },
        home: env.LOHRA_HOME,
        codexHome: env.CODEX_HOME,
        cwd: env.HOME,
        stderr: () => undefined,
        port: 0,
        registerShutdownTrigger: (shutdown) => {
          shutdown();
        },
      });
      expect(code).toBe(0);
      expect(upgrade.mock.calls[0]?.[0]).toMatchObject({
        provider,
        sessionDefaults: { model: provider === "openrouter" ? "api" : "assinatura" },
      });
    },
  );

  it("isola as rotas do pool, preserva o auxiliar e respeita o modelo explícito", async () => {
    const env = fixture("subscription");
    const parent = getProviderProfile("anthropic");
    if (parent === null) throw new Error("perfil ausente");
    const defaults = [...parent.fallbackModels];
    const auxiliary = parent.defaultAuxModel;
    const pool = new ClientPool(
      parent,
      {},
      {
        home: env.LOHRA_HOME,
        codexHome: env.CODEX_HOME,
        environment: {
          OPENROUTER_API_KEY: "teste",
          LOHRA_MODEL_ANTHROPIC: "principal",
          LOHRA_MODEL_OPENROUTER: "filho",
          LOHRA_MODEL_OPENAI_CODEX: "assinatura",
        },
        build: () => ({}),
        buildSubscription: () => ({}),
      },
    );
    expect(pool.fallbackModel(parent)).toBe("principal");
    expect(await configureFor(pool, { provider: "or", model: "  " })).toMatchObject({
      model: "filho",
      provider: { name: "openrouter" },
    });
    expect(await configureFor(pool, { provider: "openrouter", model: "explícito" })).toMatchObject({
      model: "explícito",
    });
    expect(await configureFor(pool, { provider: CODEX_PROVIDER.name })).toMatchObject({
      model: "assinatura",
    });
    expect(parent.fallbackModels).toEqual(defaults);
    expect(parent.defaultAuxModel).toBe(auxiliary);
    expect(configuredModel("anthropic", {})).toBe(defaults[0]);
    await pool.close();
  });

  it.each([
    ["  da-rota  ", "da-rota"],
    [" ", "legado"],
  ])("sugere o modelo %j com compatibilidade no init", async (value, expected) => {
    const env = {
      ...fixture(),
      LOHRA_PROVIDER: "or",
      OPENROUTER_API_KEY: "teste",
      LOHRA_MODEL: " legado ",
      LOHRA_MODEL_OPENROUTER: value,
    };
    expect(configuredModel("openrouter", env)).toBe(expected);
    const result = await cli(env, "init", "--no-input");
    expect(result.stdout).toContain(`ready — provider or, model ${expected}.`);
  });
});
