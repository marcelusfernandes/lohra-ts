// Totais do turno, inclusive o que já foi gasto antes da primeira falha.
// null em um teto dispensa essa restrição. Em uma medição é desconhecido.
export interface CorrectionUsage {
  readonly proposals: number;
  readonly calls: number;
  readonly effects: number;
  readonly elapsedMs: number;
  readonly tokens: number | null;
  readonly costMicros: number | null;
}

const fields = ["proposals", "calls", "effects", "elapsedMs", "tokens", "costMicros"] as const;

function snapshot(raw: CorrectionUsage | undefined | null) {
  if (!raw) return null;
  const { proposals, calls, effects, elapsedMs, tokens, costMicros } = raw;
  const copy = { proposals, calls, effects, elapsedMs, tokens, costMicros };
  for (const key of fields) {
    const n = copy[key];
    if (n === null && (key === "tokens" || key === "costMicros")) continue;
    if (n === null || !Number.isSafeInteger(n) || n < 0) return null;
  }
  return copy;
}

export function correctionBudget(limits: CorrectionUsage) {
  const ceiling = snapshot(limits);
  if (ceiling) ceiling.proposals = Math.min(ceiling.proposals, 3);
  let totals: CorrectionUsage | null = null;

  function record(raw: CorrectionUsage) {
    const next = snapshot(raw);
    if (!next || !ceiling) return "accounting";
    if (totals) {
      for (const key of fields) {
        const before = totals[key],
          after = next[key];
        if (before !== null && after !== null && after < before) return "accounting";
      }
      // Uso parcial posterior não preenche uma lacuna anterior.
      if (totals.tokens === null) next.tokens = null;
      if (totals.costMicros === null) next.costMicros = null;
    }
    totals = Object.freeze(next);
    if (
      (next.tokens === null && ceiling.tokens !== null) ||
      (next.costMicros === null && ceiling.costMicros !== null)
    )
      return "unmeasured";
    return null;
  }

  function exhausted(data: boolean, complete: boolean) {
    if (!ceiling || !totals) return true;
    for (const key of fields) {
      const spent = totals[key],
        cap = ceiling[key];
      if (cap === null) continue;
      if (spent === null || spent > cap) return true;
      if (!complete && spent === cap && (key !== "proposals" || data)) return true;
    }
    return false;
  }
  return {
    record,
    exhausted,
    get used() {
      return totals;
    },
  };
}
