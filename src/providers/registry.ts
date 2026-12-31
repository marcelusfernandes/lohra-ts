import type { ProviderProfile } from "./types.js";

const builtinProfiles: readonly ProviderProfile[] = Object.freeze(
  (
    [
      {
        name: "anthropic",
        apiMode: "anthropic_messages",
        aliases: ["claude"],
        displayName: "Anthropic",
        description: "Claude models via the Anthropic Messages API.",
        signupUrl: "https://console.anthropic.com/",
        envVars: ["ANTHROPIC_API_KEY"],
        baseUrl: "https://api.anthropic.com",
        modelsUrl: "https://api.anthropic.com/v1/models",
        requiresApiKey: true,
        supportsVision: true,
        // 2026-12-31 — https://platform.claude.com/docs/en/models/overview
        // https://platform.claude.com/docs/en/about-claude/model-deprecations
        // https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools
        // Opus 4.8 aceita escolha forçada. Sonnet 5.5 exige seleção explícita (#1150).
        fallbackModels: [
          "claude-opus-4-8",
          "claude-sonnet-5-5",
          "claude-sonnet-5-6",
          "claude-opus-5-5",
          "claude-haiku-5-5",
        ],
        defaultMaxTokens: 16000,
        defaultAuxModel: "claude-haiku-5-5",
        modelWindows: {
          "claude-opus-4-8": 1_000_000,
          "claude-sonnet-5-5": 1_000_000,
          "claude-sonnet-5-6": 1_000_000,
          "claude-opus-5-5": 1_000_000,
          "claude-haiku-5-5": 1_000_000,
        },
        // Preserva o piso conservador para IDs antigos fora da tabela (#250).
        defaultContextWindow: 200_000,
      },
      {
        name: "openai",
        apiMode: "chat_completions",
        aliases: ["oai"],
        displayName: "OpenAI",
        description: "OpenAI models via the Chat Completions API.",
        signupUrl: "https://platform.openai.com/",
        envVars: ["OPENAI_API_KEY"],
        baseUrl: "https://api.openai.com/v1",
        modelsUrl: "https://api.openai.com/v1/models",
        requiresApiKey: true,
        supportsVision: true,
        // 2026-12-31 — https://developers.openai.com/api/docs/deprecations
        // https://developers.openai.com/api/docs/models/gpt-4o
        // https://developers.openai.com/api/docs/models/gpt-4o-mini
        // Retirada em 2027-01-14. A migração para Luna exige adaptar o transporte
        // de ferramentas em Chat Completions. A assinatura usa CODEX_PROVIDER.
        fallbackModels: ["gpt-4o", "gpt-4o-mini"],
        defaultMaxTokens: 16000,
        defaultAuxModel: "gpt-4o-mini",
        modelWindows: {
          "gpt-4o": 128_000,
          "gpt-4o-mini": 128_000,
        },
        defaultContextWindow: 128_000,
      },
      {
        name: "openrouter",
        apiMode: "chat_completions",
        aliases: ["or"],
        displayName: "OpenRouter",
        description: "Many models behind one OpenAI-compatible endpoint.",
        signupUrl: "https://openrouter.ai/",
        envVars: ["OPENROUTER_API_KEY"],
        baseUrl: "https://openrouter.ai/api/v1",
        modelsUrl: "https://openrouter.ai/api/v1/models",
        requiresApiKey: true,
        supportsVision: false,
        // 2026-12-31 — https://openrouter.ai/api/v1/models
        // Mantém o destino já escolhido para quem não indica modelo (#1148).
        // O catálogo anunciou tools, tool_choice e max_tokens nos quatro IDs.
        fallbackModels: [
          "openai/gpt-4o-mini",
          "openai/gpt-6.2-sol",
          "anthropic/claude-haiku-5.5",
          "anthropic/claude-sonnet-5.5",
        ],
        defaultMaxTokens: 8192,
        defaultAuxModel: "",
        modelWindows: {
          "anthropic/claude-haiku-5.5": 1_000_000,
          "anthropic/claude-sonnet-5.5": 1_000_000,
          "openai/gpt-6.2-sol": 1_050_000,
          "openai/gpt-4o-mini": 128_000,
        },
      },
      {
        name: "deepseek",
        apiMode: "chat_completions",
        aliases: [],
        displayName: "DeepSeek",
        description: "DeepSeek via the OpenAI-compatible API.",
        signupUrl: "https://platform.deepseek.com/",
        envVars: ["DEEPSEEK_API_KEY"],
        baseUrl: "https://api.deepseek.com",
        modelsUrl: "",
        requiresApiKey: true,
        supportsVision: false,
        // 2026-12-31 — https://api-docs.deepseek.com/quick_start/pricing/
        // https://api-docs.deepseek.com/api/list-models/
        fallbackModels: ["deepseek-flash", "deepseek-v4-pro"],
        defaultMaxTokens: 8192,
        defaultAuxModel: "deepseek-flash",
        modelWindows: {
          "deepseek-flash": 1_048_576,
          "deepseek-v4-pro": 1_048_576,
        },
      },
      {
        name: "groq",
        apiMode: "chat_completions",
        aliases: [],
        displayName: "Groq",
        description: "Fast inference via Groq's OpenAI-compatible API.",
        signupUrl: "https://console.groq.com/",
        envVars: ["GROQ_API_KEY"],
        baseUrl: "https://api.groq.com/openai/v1",
        modelsUrl: "",
        requiresApiKey: true,
        supportsVision: false,
        // 2026-12-31 — https://console.groq.com/docs/models
        fallbackModels: ["openai/gpt-oss-120b", "openai/gpt-oss-20b"],
        defaultMaxTokens: 8192,
        defaultAuxModel: "",
        modelWindows: {
          "openai/gpt-oss-120b": 131_072,
          "openai/gpt-oss-20b": 131_072,
          // Llama 3.3 continua disponível para contas Enterprise.
          "llama-3.3-70b-versatile": 131_072,
        },
      },
      {
        name: "together",
        apiMode: "chat_completions",
        aliases: [],
        displayName: "Together AI",
        description: "Open models via Together's OpenAI-compatible endpoint.",
        signupUrl: "https://api.together.xyz/",
        envVars: ["TOGETHER_API_KEY"],
        baseUrl: "https://api.together.xyz/v1",
        modelsUrl: "",
        requiresApiKey: true,
        supportsVision: false,
        // 2026-12-31 — https://docs.together.ai/docs/serverless/models
        fallbackModels: ["deepseek-ai/DeepSeek-V4.1-Flash"],
        defaultMaxTokens: 8192,
        defaultAuxModel: "",
        modelWindows: {
          "deepseek-ai/DeepSeek-V4.1-Flash": 1_000_000,
        },
      },
      {
        name: "gemini",
        apiMode: "chat_completions",
        aliases: ["google"],
        displayName: "Google Gemini",
        description: "Gemini via Google's OpenAI-compatible endpoint.",
        signupUrl: "https://aistudio.google.com/",
        envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
        modelsUrl: "",
        requiresApiKey: true,
        supportsVision: true,
        // 2026-12-31 — https://aistudio.google.com/docs/openai
        // https://aistudio.google.com/docs/models/gemini-helium
        // https://aistudio.google.com/docs/models/gemini-4-neon
        fallbackModels: ["gemini-helium", "gemini-4-neon"],
        defaultMaxTokens: 8192,
        defaultAuxModel: "",
        modelWindows: {
          "gemini-helium": 1_048_576,
          "gemini-4-neon": 1_048_576,
        },
      },
      {
        name: "xai",
        apiMode: "chat_completions",
        aliases: ["grok"],
        displayName: "xAI",
        description: "Grok models via xAI's OpenAI-compatible API.",
        signupUrl: "https://console.x.ai/",
        envVars: ["XAI_API_KEY"],
        baseUrl: "https://api.x.ai/v1",
        modelsUrl: "",
        requiresApiKey: true,
        supportsVision: true,
        // 2026-12-31 — https://docs.grok.com/developers/models/grok-4.7
        // https://docs.grok.com/developers/models/grok-4.3
        fallbackModels: ["grok-4.7", "grok-4.3"],
        defaultMaxTokens: 8192,
        defaultAuxModel: "grok-4.3",
        modelWindows: {
          "grok-4.7": 500_000,
          "grok-4.3": 1_000_000,
        },
      },
      {
        name: "glm",
        apiMode: "chat_completions",
        aliases: ["zhipu", "zai"],
        displayName: "Zhipu GLM",
        description: "GLM models via Z.ai's OpenAI-compatible API.",
        signupUrl: "https://z.ai/",
        envVars: ["ZHIPUAI_API_KEY", "ZAI_API_KEY", "GLM_API_KEY"],
        baseUrl: "https://api.z.ai/api/paas/v4",
        modelsUrl: "",
        requiresApiKey: true,
        supportsVision: false,
        fallbackModels: ["glm-5.3", "glm-5.3-flash"],
        defaultMaxTokens: 8192,
        defaultAuxModel: "glm-5.3-flash",
      },
      {
        name: "kimi",
        apiMode: "chat_completions",
        aliases: ["moonshot"],
        displayName: "Moonshot Kimi",
        description: "Kimi models via Moonshot's OpenAI-compatible API.",
        signupUrl: "https://platform.moonshot.ai/",
        envVars: ["MOONSHOT_API_KEY"],
        baseUrl: "https://api.moonshot.ai/v1",
        modelsUrl: "",
        requiresApiKey: true,
        supportsVision: true,
        fallbackModels: ["kimi-k3", "kimi-k2.6"],
        defaultMaxTokens: 8192,
        defaultAuxModel: "kimi-k2.6",
      },
      {
        name: "ollama",
        apiMode: "chat_completions",
        aliases: [],
        displayName: "Ollama",
        description: "Local models via Ollama's OpenAI-compatible API.",
        signupUrl: "",
        envVars: ["OLLAMA_API_KEY"],
        baseUrl: "http://localhost:11434/v1",
        modelsUrl: "",
        requiresApiKey: false,
        supportsVision: false,
        fallbackModels: [],
        defaultMaxTokens: 8192,
        defaultAuxModel: "",
      },
    ] satisfies readonly ProviderProfile[]
  ).map((profile) =>
    Object.freeze({
      ...profile,
      authType: "api_key" as const,
      defaultHeaders: Object.freeze({}),
      fixedTemperature: null,
      aliases: Object.freeze([...profile.aliases]),
      envVars: Object.freeze([...profile.envVars]),
      fallbackModels: Object.freeze([...profile.fallbackModels]),
      // exactOptionalPropertyTypes: só reintroduz a chave quando havia
      // valor — um `modelWindows: undefined` explícito violaria o tipo
      // opcional de `ProviderProfile.modelWindows`.
      ...(profile.modelWindows === undefined
        ? {}
        : { modelWindows: Object.freeze({ ...profile.modelWindows }) }),
    }),
  ),
);

const aliases = new Map<string, ProviderProfile>();
for (const profile of builtinProfiles) {
  for (const value of [profile.name, ...profile.aliases]) {
    const key = value.toLowerCase();
    if (aliases.has(key)) throw new Error(`PROVIDER_ALIAS_COLLISION:${key}`);
    aliases.set(key, profile);
  }
}

/** Mirrors Python's `_REGISTRY: dict[str, ProviderProfile]` — the single
 * source `list_providers()` reads from, keyed by verbatim (non-lowercased)
 * name so re-registering a name keeps its original insertion position. Both
 * builtins and `registerProvider` additions go through this map, so a
 * dynamically registered profile is visible to env-var auto-detection
 * (`resolveProviderName`'s scan over `listProviders()`), exactly like the
 * oracle. */
const registry = new Map<string, ProviderProfile>();
for (const profile of builtinProfiles) registry.set(profile.name, profile);

export function listProviders(): readonly ProviderProfile[] {
  return Array.from(registry.values());
}
export function getProviderProfile(value: string): ProviderProfile | null {
  return aliases.get(value.toLowerCase()) ?? null;
}
export function knownProviderNames(): readonly string[] {
  return Array.from(registry.values(), (p) => p.name).toSorted();
}

export function registerProvider(profile: ProviderProfile): void {
  registry.set(profile.name, profile);
  aliases.set(profile.name, profile);
  for (const alias of profile.aliases) aliases.set(alias, profile);
}

export function getMaxTokens(provider: string, _model?: string): number {
  const profile = getProviderProfile(provider);
  if (profile === null) throw new Error(`UNKNOWN_PROVIDER:${provider}`);
  return profile.defaultMaxTokens;
}

export const CODEX_PROVIDER: ProviderProfile = Object.freeze({
  name: "openai-codex",
  apiMode: "responses",
  aliases: Object.freeze([]),
  displayName: "OpenAI Codex",
  description: "OpenAI Responses through an explicitly enabled Codex subscription.",
  signupUrl: "",
  envVars: Object.freeze([]),
  baseUrl: "https://chatgpt.com/backend-api/codex",
  modelsUrl: "",
  requiresApiKey: false,
  supportsVision: true,
  // #998: sem modelo fixo. O padrão da rota Codex é o do próprio Codex
  // (`resolveCodexDefaultModel`, src/auth/codex.ts); `--model` sobrepõe.
  fallbackModels: Object.freeze([]),
  defaultMaxTokens: 16000,
  defaultAuxModel: "",
  modelWindows: Object.freeze({
    // fonte: https://developers.openai.com/api/docs/models/gpt-5.5,
    // 2026-09-10 — "1,050,000 context window"; a mesma página lista
    // "128,000 max output tokens" e um preço diferente acima de 272K de
    // entrada, mas nenhum dos dois é a janela de contexto (issue #250).
    "gpt-5.5": 1_050_000,
  }),
  // piso do provedor — mesma fonte de modelWindows acima
  // (developers.openai.com/api/docs/models/gpt-5.5, 2026-09-10). "gpt-5.5"
  // é o único modelo da família GPT-5.x com janela verificada nesta tabela
  // (o modelo em uso vem do Codex, #998), então a janela dele é o piso: um
  // modelo de subscription do Codex futuro, ainda sem entrada própria na
  // tabela, cai aqui — não em "128,000 max output tokens" (métrica
  // diferente de janela de contexto) nem no default global de 200000.
  defaultContextWindow: 1_050_000,
  authType: "oauth_external",
  defaultHeaders: Object.freeze({}),
  fixedTemperature: null,
});

/**
 * `getProviderProfile` on its own, plus `CODEX_PROVIDER` resolved by its
 * real name ("openai-codex") -- `CODEX_PROVIDER` is deliberately absent
 * from `aliases`/`registry` above (the subscription route isn't selectable
 * via `--provider`), so a bare `getProviderProfile("openai-codex")` returns
 * null on purpose. For a caller that already resolved the ACTUAL provider a
 * turn is running under (`ConversationRuntime.runTurn`'s own `provider`
 * argument, never a raw `--provider`/gateway-deps string a user typed),
 * that null is a bug, not a feature: `src/conversation/compaction.ts`'s
 * window resolution and the gateway ws's `maxTokens` resolution
 * (`src/gateway/ws/connection.ts`) both need the Codex profile here (issue
 * #287). `"codex"` itself still resolves to null -- the alias was
 * deliberately never added, so `--provider codex` keeps failing exactly
 * like before.
 */
export function getProviderProfileIncludingCodex(name: string): ProviderProfile | null {
  if (name === CODEX_PROVIDER.name) return CODEX_PROVIDER;
  return getProviderProfile(name);
}
