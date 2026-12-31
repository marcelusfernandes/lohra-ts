import type { CostEstimate, ModelPrice, Usage } from "./types.js";

export const PRICE_SNAPSHOT_DATE = "2026-08-28";
const source = `snapshot ${PRICE_SNAPSHOT_DATE}`;
// https://platform.claude.com/docs/en/about-claude/pricing
// A tabela recebe uso agregado. Haiku 5.5 tem duas faixas por requisição,
// que o total do turno não distingue, e fica sem estimativa automática.
const anthropicRates = {
  source: "Anthropic 2026-12-31",
  note: "global routing, 5-minute cache writes",
};
const sonnet: ModelPrice = {
  ...anthropicRates,
  inputPerMillion: 2,
  outputPerMillion: 10,
  cacheReadPerMillion: 0.1,
  cacheWritePerMillion: 2.5,
};
const prices = new Map<string, ModelPrice>([
  [
    "anthropic\0claude-opus-4-8",
    {
      ...anthropicRates,
      inputPerMillion: 5,
      outputPerMillion: 25,
      cacheReadPerMillion: 0.5,
      cacheWritePerMillion: 6.25,
    },
  ],
  ["anthropic\0claude-sonnet-5-5", sonnet],
  ["anthropic\0claude-sonnet-5-6", sonnet],
  [
    "anthropic\0claude-opus-5-5",
    {
      ...anthropicRates,
      inputPerMillion: 4,
      outputPerMillion: 20,
      cacheReadPerMillion: 0.2,
      cacheWritePerMillion: 5,
    },
  ],
  [
    "openai\0gpt-4o-mini",
    {
      inputPerMillion: 0.15,
      outputPerMillion: 0.6,
      cacheReadPerMillion: 0.075,
      source,
      note: "no cache write price — billed as input",
    },
  ],
  [
    "openai\0gpt-5.5",
    {
      inputPerMillion: 5,
      outputPerMillion: 30,
      cacheReadPerMillion: 0.5,
      source,
    },
  ],
  [
    "anthropic\0claude-haiku-4-5",
    {
      inputPerMillion: 1,
      outputPerMillion: 5,
      cacheReadPerMillion: 0.1,
      cacheWritePerMillion: 1.25,
      source,
    },
  ],
]);
export type PriceTable = ReadonlyMap<string, ModelPrice>;
const equivalents = new Map<string, readonly [string, string]>([
  ["openai-codex\0gpt-5.5", ["openai", "gpt-5.5"]],
]);
export function priceKey(provider: string, model: string): string {
  return `${provider}\0${model}`;
}
function lookup(table: PriceTable, provider: string, model: string): ModelPrice | undefined {
  const exact = table.get(priceKey(provider, model));
  if (exact) return exact;
  let found: readonly [string, ModelPrice] | undefined;
  for (const [key, value] of table) {
    const [p, m] = key.split("\0") as [string, string];
    if (p !== provider || !model.startsWith(m)) continue;
    const rest = model.slice(m.length);
    if (rest && !["-", ".", ":", "/", "@"].includes(rest[0] ?? "")) continue;
    if (found === undefined || m.length > found[0].length) found = [m, value];
  }
  return found?.[1];
}
export function estimateCost(
  value: Usage | null,
  options: {
    readonly provider: string;
    readonly model: string;
    readonly table?: PriceTable;
    readonly overrides?: PriceTable;
    readonly equivalents?: ReadonlyMap<string, readonly [string, string]>;
  },
): CostEstimate | null {
  if (value === null) return null;
  let provider = options.provider,
    model = options.model,
    basis: CostEstimate["basis"] =
      provider === "ollama"
        ? "local"
        : provider === "openai-codex" ||
            (options.equivalents ?? equivalents).has(priceKey(provider, model))
          ? "api_equivalent"
          : "api_list_price";
  const direct = lookup(options.overrides ?? new Map(), provider, model);
  if (direct) return calculate(value, direct, basis);
  if (provider === "ollama") return { usd: 0, grossUsd: 0, savedUsd: 0, basis: "local" };
  if (provider === "openrouter") return null;
  const mapped = (options.equivalents ?? equivalents).get(priceKey(provider, model));
  if (mapped) {
    [provider, model] = mapped;
    basis = "api_equivalent";
  }
  const price =
    lookup(options.overrides ?? new Map(), provider, model) ??
    lookup(options.table ?? prices, provider, model);
  return price ? calculate(value, price, basis) : null;
}
function calculate(value: Usage, price: ModelPrice, basis: CostEstimate["basis"]): CostEstimate {
  const input = price.inputPerMillion,
    output = price.outputPerMillion;
  const real =
    (value.inputTokens * input +
      value.cacheReadTokens * (price.cacheReadPerMillion ?? input) +
      value.cacheWriteTokens * (price.cacheWritePerMillion ?? input) +
      value.outputTokens * output +
      value.reasoningTokens * (price.reasoningPerMillion ?? 0)) /
    1_000_000;
  const gross =
    ((value.inputTokens + value.cacheReadTokens + value.cacheWriteTokens) * input +
      value.outputTokens * output +
      value.reasoningTokens * (price.reasoningPerMillion ?? 0)) /
    1_000_000;
  const result: {
    usd: number;
    grossUsd: number;
    savedUsd: number;
    basis: CostEstimate["basis"];
    source?: string;
    note?: string;
  } = { usd: real, grossUsd: gross, savedUsd: Math.max(gross - real, 0), basis };
  if (price.source) result.source = price.source;
  if (price.note) result.note = price.note;
  return result;
}
