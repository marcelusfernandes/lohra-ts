import { describe, expect, it } from "vitest";

import { fetchModels, ProviderModels } from "../src/catalog/index.js";
import { getProviderProfile } from "../src/providers/registry.js";
import { suggestTiers } from "../src/workflow/tiers-suggest.js";

const router = "openrouter";
const small = "z-ai/glm-5.3-flash";
const medium = "google/gemini-3.8-flash";
const big = "openai/gpt-6.2-astra";
const route = (model: string, provider = router) => ({ provider, model });

function suggest(models: string[], provider = router) {
  return suggestTiers(new ProviderModels(provider, "live", models));
}

async function fetchFixture(data: unknown[]) {
  const profile = getProviderProfile(router);
  if (!profile) throw new Error("missing profile");
  return fetchModels(profile, "fixture", {
    get: () =>
      Promise.resolve({ status: 200, body: new TextEncoder().encode(JSON.stringify({ data })) }),
  });
}

describe("suggestTiers", () => {
  it("separates light, operational and review families and ignores input order", () => {
    const models = [
      "z-ai/glm-4.7-flash",
      "google/gemini-3.7-flash",
      "openai/gpt-6-astra",
      "anthropic/claude-opus-5.5",
      "openai/gpt-6.2-sol",
      "anthropic/claude-haiku-5.5",
      small,
      medium,
      big,
    ];
    const expected = { small: route(small), medium: route(medium), big: route(big) };
    expect(suggest(models)).toEqual(expected);
    expect(suggest([...models].reverse())).toEqual(expected);
  });

  it("compares version components numerically, and breaks equal ranks deterministically", () => {
    const newest = "google/gemini-3.10-flash";
    const models = ["google/gemini-3.9-flash", newest, "google/gemini-2.99-flash"];
    expect(suggest(models)).toEqual({ medium: route(newest) });
    expect(suggest(models.reverse())).toEqual({ medium: route(newest) });
    const aliases = ["openai/gpt-6-astra", "openai/gpt-6.0-astra"];
    expect(suggest(aliases)).toEqual(suggest([...aliases].reverse()));
  });

  it("uses native IDs only on the corresponding route and retains the exact returned ID", () => {
    const ids = ["claude-haiku-4-5", "claude-sonnet-4-6", "claude-opus-4-8", "claude-opus-5-5"];
    expect(suggest([...ids, big, "gpt-6.2-astra"], "anthropic")).toEqual({
      small: route("claude-haiku-4-5", "anthropic"),
      medium: route("claude-sonnet-4-6", "anthropic"),
      big: route("claude-opus-5-5", "anthropic"),
    });
    expect(
      suggest([...ids, "gpt-6.2-astra", "z-ai/gemini-3.8-flash", "openai/claude-opus-5.5"]),
    ).toEqual({});
    expect(suggest([big, "gpt-6.2-astra"], "openai")).toEqual({
      big: route("gpt-6.2-astra", "openai"),
    });
    expect(suggest(["gpt-6.2-astra"], "ollama")).toEqual({});
    expect(suggest(["gemini-3.8-flash"], "gemini")).toEqual({
      medium: route("gemini-3.8-flash", "gemini"),
    });
    expect(suggest(["glm-5.3-flash"], "glm")).toEqual({ small: route("glm-5.3-flash", "glm") });
  });

  it("keeps levels empty for unavailable, unknown and partial catalogs", () => {
    expect(suggest([])).toEqual({});
    expect(suggest([big])).toEqual({ big: route(big) });
    expect(suggest(["anthropic/claude-opus-5.5"])).toEqual({
      big: route("anthropic/claude-opus-5.5"),
    });
    for (const source of ["error", "skipped"] as const)
      expect(suggestTiers(new ProviderModels(router, source, [small]))).toEqual({});
    expect(suggest([small, medium, big], "unregistered")).toEqual({});
  });

  it("rejects variants outside the recognized stable chat classes", () => {
    expect(
      suggest([
        "google/gemini-3.8-flash-image",
        "openai/text-embedding-3-large",
        "google/gemini-3.8-flash-preview",
        "openai/gpt-6.2-astra:batch",
        "openai/gpt-6.2-astra-pro",
        "z-ai/glm-5.3-flashx-legal",
        "z-ai/glm-5.3-flash:tee",
        "custom/gpt-6.2-astra",
        "google/gemini-latest-flash",
      ]),
    ).toEqual({});
  });

  it("respects advertised tools and text modalities without leaking internal metadata into models JSON", async () => {
    const entry = await fetchFixture([
      { id: small, supported_parameters: ["tools"], architecture: { output_modalities: ["text"] } },
      { id: medium, supported_parameters: ["temperature"] },
      { id: big, supported_parameters: ["tools"], architecture: { output_modalities: ["image"] } },
    ]);
    expect(suggestTiers(entry)).toEqual({ small: route(small) });
    expect(JSON.parse(JSON.stringify(entry))).toEqual({
      provider: router,
      source: "live",
      total: 3,
      models: [small, medium, big],
      windows: { [small]: null, [medium]: null, [big]: null },
    });
  });

  it("does not let duplicate IDs or malformed capability lists hide exclusions", async () => {
    const data = [
      { id: small, supported_parameters: ["tools"] },
      { id: small, supported_parameters: [] },
      { id: medium, supported_parameters: "tools" },
      { id: big, architecture: { input_modalities: ["audio"] } },
    ];
    expect(suggestTiers(await fetchFixture(data))).toEqual({});
    expect(suggestTiers(await fetchFixture(data.reverse()))).toEqual({});
  });
});
