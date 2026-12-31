import { describe, expect, it } from "vitest";

import { buildCatalog } from "../src/catalog/catalog.js";
import { configuredModel } from "../src/onboarding/provider-selection.js";
import { estimateCost } from "../src/pricing/estimate.js";
import {
  CODEX_PROVIDER,
  getProviderProfile,
  resolveContextWindow,
} from "../src/providers/index.js";

describe("modelos de reserva de 2026-12-31 (#1137)", () => {
  it.each([
    ["anthropic", "claude-opus-4-8", "claude-haiku-5-5", 1_000_000],
    ["openai", "gpt-6-luna", "gpt-6-luna", 1_050_000],
    ["openrouter", "openai/gpt-4o-mini", "", 128_000],
    ["deepseek", "deepseek-flash", "deepseek-flash", 1_048_576],
    ["groq", "openai/gpt-oss-120b", "", 131_072],
    ["together", "deepseek-ai/DeepSeek-V4.1-Flash", "", 1_000_000],
    ["gemini", "gemini-helium", "", 1_048_576],
    ["xai", "grok-4.7", "grok-4.3", 500_000],
  ] as const)(
    "resolve %s sem consulta e conserva a preferência explícita",
    (provider, first, auxiliary, tokens) => {
      const profile = getProviderProfile(provider);
      if (!profile) throw new Error(provider);
      expect(configuredModel(provider, {})).toBe(first);
      expect(
        configuredModel(provider, { [`LOHRA_MODEL_${provider.toUpperCase()}`]: "chosen" }),
      ).toBe("chosen");
      expect(profile.defaultAuxModel).toBe(auxiliary);
      expect(resolveContextWindow({ provider, model: first, profile })).toEqual({
        tokens,
        source: "table",
      });
      expect(Object.isFrozen(profile.fallbackModels)).toBe(true);
      for (const model of profile.fallbackModels) {
        expect(profile.modelWindows?.[model]).toBeGreaterThan(0);
      }
      if (auxiliary) expect(profile.fallbackModels).toContain(auxiliary);
    },
  );

  it("mantém o destino do OpenRouter até o usuário escolher uma alternativa", () => {
    const profile = getProviderProfile("openrouter");
    expect(profile?.fallbackModels).toEqual([
      "openai/gpt-4o-mini",
      "openai/gpt-6.2-sol",
      "anthropic/claude-haiku-5.5",
      "anthropic/claude-sonnet-5.5",
    ]);
    const model = "anthropic/claude-sonnet-5.5";
    expect(configuredModel("openrouter", { LOHRA_MODEL_OPENROUTER: model })).toBe(model);
    expect(profile?.modelWindows?.[model]).toBe(1_000_000);
  });

  it("remove aliases descontinuados e mantém os IDs da POC Anthropic", () => {
    expect(getProviderProfile("anthropic")?.fallbackModels).toEqual(
      expect.arrayContaining(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]),
    );
    for (const [name, retired] of [
      ["openai", "gpt-4o"],
      ["openai", "gpt-4o-mini"],
      ["gemini", "gemini-2.0-flash"],
      ["gemini", "gemini-1.5-pro"],
      ["deepseek", "deepseek-chat"],
      ["deepseek", "deepseek-reasoner"],
      ["groq", "llama-3.3-70b-versatile"],
      ["together", "meta-llama/Llama-3.3-70B-Instruct-Turbo"],
    ] as const) {
      expect(getProviderProfile(name)?.fallbackModels).not.toContain(retired);
    }
  });

  it("mantém a reserva separada do catálogo remoto e do login da assinatura", async () => {
    const providers = ["anthropic"];
    const skipped = await buildCatalog({ providers, environment: {} });
    const failed = await buildCatalog({
      providers,
      environment: { ANTHROPIC_API_KEY: "fixture" },
      client: { get: () => Promise.resolve({ status: 503, body: new Uint8Array() }) },
    });
    expect(skipped.get("anthropic")).toMatchObject({ source: "skipped", models: [] });
    expect(failed.get("anthropic")).toMatchObject({ source: "error", models: [] });
    expect(configuredModel("anthropic", {})).toBe("claude-opus-4-8");
    expect(configuredModel("anthropic", { LOHRA_MODEL_ANTHROPIC: "claude-sonnet-5-5" })).toBe(
      "claude-sonnet-5-5",
    );
    expect(CODEX_PROVIDER.fallbackModels).toEqual([]);
    expect(CODEX_PROVIDER.defaultAuxModel).toBe("");
  });

  it("usa tarifas globais de Sonnet e Opus com gravação de cinco minutos e não chuta a faixa do Haiku", () => {
    const cost = (model: string) =>
      estimateCost(
        {
          inputTokens: 1000,
          outputTokens: 200,
          cacheReadTokens: 1000,
          cacheWriteTokens: 100,
          reasoningTokens: 0,
        },
        { provider: "anthropic", model },
      );
    expect(cost("claude-sonnet-5-5")?.usd).toBeCloseTo(0.00435, 8);
    expect(cost("claude-sonnet-5-6")?.usd).toBeCloseTo(0.00435, 8);
    expect(cost("claude-opus-4-8")?.usd).toBeCloseTo(0.011125, 8);
    expect(cost("claude-opus-5-5")?.usd).toBeCloseTo(0.0087, 8);
    expect(cost("claude-haiku-5-5")).toBeNull();
  });
});
