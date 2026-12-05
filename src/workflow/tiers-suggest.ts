import type { ProviderModels } from "../catalog/types.js";
import type { TierMap } from "./tiers.js";

export function suggestTiers(_entry: ProviderModels): TierMap {
  throw new Error("not implemented: suggestTiers");
}
