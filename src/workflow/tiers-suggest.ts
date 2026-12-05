import type { ProviderModels } from "../catalog/types.js";
import { MODEL_TIERS, type ModelTierName, type Tier, type TierMap } from "./tiers.js";

// Priority is explicit *within* a level. Never compare versions across
// families or fill a missing level from a higher one. Only match the exact
// stable class: no preview, batch, specialist, opaque alias or paid upgrade.
type Family = readonly [direct: string, vendor: string, pattern: RegExp];
const families: Record<ModelTierName, readonly Family[]> = {
  // Light, repetitive operations.
  small: [
    ["glm", "z-ai", /^glm-(\d{1,3})(?:\.(\d{1,3}))?-flash$/],
    ["gemini", "google", /^gemini-(\d{1,3})(?:\.(\d{1,3}))?-flash-lite$/],
    ["openai", "openai", /^gpt-(\d{1,3})(?:\.(\d{1,3}))?-luna$/],
    ["openai", "openai", /^gpt-(\d{1,3})(?:\.(\d{1,3}))?-mini$/],
    ["anthropic", "anthropic", /^claude-haiku-(\d{1,3})(?:[.-](\d{1,3}))?$/],
  ],
  // General-purpose execution.
  medium: [
    ["gemini", "google", /^gemini-(\d{1,3})(?:\.(\d{1,3}))?-flash$/],
    ["glm", "z-ai", /^glm-(\d{1,3})(?:\.(\d{1,3}))?$/],
    ["openai", "openai", /^gpt-(\d{1,3})(?:\.(\d{1,3}))?-sol$/],
    ["anthropic", "anthropic", /^claude-sonnet-(\d{1,3})(?:[.-](\d{1,3}))?$/],
  ],
  // Review and complex reasoning.
  big: [
    ["openai", "openai", /^gpt-(\d{1,3})(?:\.(\d{1,3}))?-astra$/],
    ["anthropic", "anthropic", /^claude-opus-(\d{1,3})(?:[.-](\d{1,3}))?$/],
    ["gemini", "google", /^gemini-(\d{1,3})(?:\.(\d{1,3}))?-pro$/],
  ],
};

function latest(
  provider: string,
  ids: readonly string[],
  [direct, vendor, pattern]: Family,
): string | undefined {
  const router = provider === "openrouter";
  if (!router && provider !== direct && !(provider === "openai-codex" && direct === "openai"))
    return undefined;
  const prefix = router ? vendor + "/" : "";
  let best: { id: string; major: number; minor: number } | undefined;
  for (const id of ids) {
    if (!id.startsWith(prefix)) continue;
    const match = pattern.exec(id.slice(prefix.length));
    if (!match) continue;
    const major = Number(match[1]);
    const minor = Number(match[2] ?? 0);
    if (
      !best ||
      major > best.major ||
      (major === best.major && (minor > best.minor || (minor === best.minor && id < best.id)))
    ) {
      best = { id, major, minor };
    }
  }
  return best?.id;
}

/** Select from exactly one route. The caller distinguishes unavailable catalogs
 * from reachable providers with no eligible candidate for a particular level. */
export function suggestTiers(entry: ProviderModels): TierMap {
  if (entry.source === "error" || entry.source === "skipped") return {};
  const excluded = new Set(entry.incompatibleWithTools);
  const eligible = entry.models.filter((id) => !excluded.has(id));
  const tiers: Partial<Record<ModelTierName, Tier>> = {};
  for (const level of MODEL_TIERS) {
    for (const family of families[level]) {
      const model = latest(entry.provider, eligible, family);
      if (model !== undefined) {
        tiers[level] = { provider: entry.provider, model };
        break;
      }
    }
  }
  return tiers;
}
