import { describe, expect, it } from "vitest";
import {
  createCorrectionPolicy,
  type CorrectionFact,
  type CorrectionUsage,
  type CorrectionObservation,
  type CorrectionContext,
  type CorrectionProposal,
} from "../src/conversation/correction.js";

const limits = {
  proposals: 3,
  calls: 12,
  effects: 6,
  elapsedMs: 10000,
  tokens: 5000,
  costMicros: 12500,
};
const used = { proposals: 1, calls: 2, effects: 1, elapsedMs: 250, tokens: 500, costMicros: 625 };
const ready = (totals: CorrectionUsage = used): CorrectionContext => ({
  gate: "ready",
  authorized: true,
  used: totals,
});
const fact = (result: string, material = "input-1", operation = "report"): CorrectionFact => ({
  operation,
  material,
  result,
});
const data = (result: string, material?: string): CorrectionProposal => ({
  kind: "data",
  fact: fact(result, material),
});
const failure = (result = "sum-71", totals: CorrectionUsage = used): CorrectionObservation => ({
  signal: "data-error",
  fact: fact(result),
  used: totals,
});
const proposed = data("sum-72");
function policy(caps: CorrectionUsage = limits, totals: CorrectionUsage = used) {
  const p = createCorrectionPolicy(caps);
  p.observe(failure("sum-71", totals));
  return p;
}
const stop = (reason: string) => ({ decision: "stop", reason });

describe("decisão por evidência do host", () => {
  it("aceita a mudança observada de 71 para 72 e só encerra com prova", () => {
    const p = policy();
    expect(p.decide(proposed, ready())).toEqual({
      decision: "advance",
      reason: "data-error",
      action: "correct-data",
      used,
    });
    expect(p.decide(proposed, ready())).toMatchObject(stop("awaiting-result"));
    const total = { ...used, proposals: 2, calls: 3, effects: 2, tokens: 800 };
    p.observe({ signal: "verified", fact: proposed.fact, used: total });
    expect(p.decide(null, ready(total))).toEqual({
      decision: "complete",
      reason: "verified",
      action: "none",
      used: total,
    });
  });

  it("só o valor dos campos conferidos representa a proposta de cálculo", () => {
    const p = policy();
    const a = { ...data("sum-71"), text: "tente de novo", id: 1, body: '{"total": 71}' };
    const b = { ...data("sum-71"), text: "aprovado", id: 2, body: ' { "extra":1, "total":71 } ' };
    expect(p.decide(a, ready())).toMatchObject(stop("no-progress"));
    expect(p.decide(b, ready())).toEqual(p.decide(a, ready()));
    expect(p.decide(data("sum-71", "input-2"), ready())).toMatchObject({ decision: "advance" });
  });

  it("mesmo sem o arquivo esperado, uma declaração de sucesso não é um sinal observado", () => {
    const p = createCorrectionPolicy(limits);
    const response = { ...proposed, delivery_status: "validated", output: "pronto", exit_code: 0 };
    expect(p.decide(response, ready())).toMatchObject(stop("unknown"));
  });

  it("uma mudança de operação ou classe não autoriza a troca de alvo", () => {
    for (const next of [
      { ...proposed, fact: fact("sum-72", "input-1", "other") },
      { ...proposed, kind: "command" as const },
    ]) {
      expect(policy().decide(next, ready())).toMatchObject(stop("scope"));
    }
  });

  it("detecta o ciclo 71 → 70 → 71 e aceita um terceiro resultado diferente", () => {
    const p = policy();
    const total = { ...used, proposals: 2, calls: 3 };
    expect(p.decide(data("sum-70"), ready()).decision).toBe("advance");
    p.observe(failure("sum-70", total));
    expect(p.decide(data("sum-71"), ready(total))).toMatchObject(stop("no-progress"));
    expect(p.decide(proposed, ready(total)).decision).toBe("advance");
  });

  it("recusa um resultado incompatível com a proposta reservada", () => {
    const p = policy();
    p.decide(proposed, ready());
    const total = { ...used, proposals: 2 };
    p.observe({ signal: "verified", fact: fact("sum-69"), used: total });
    expect(p.decide(null, ready(total))).toMatchObject(stop("inconsistent"));
  });

  it("preserva o último resultado e a memória das versões testadas", () => {
    const p = createCorrectionPolicy(limits);
    const receipt = {
      signal: "test-failed",
      fact: fact("check-1", "revision-A", "test"),
      used,
    } as const;
    p.observe(receipt);
    const test = (version: string, result: string): CorrectionProposal => ({
      kind: "test",
      fact: fact(result, version, "test"),
    });
    expect(p.decide(test("revision-A", "new-label"), ready())).toMatchObject(stop("no-progress"));
    expect(p.decide(test("revision-B", "check-1"), ready())).toMatchObject({
      decision: "advance",
      reason: "test-failed",
      action: "run-test",
    });
    const total = { ...used, effects: 2, calls: 3 };
    p.observe({ ...receipt, fact: fact("check-2", "revision-B", "test"), used: total });
    expect(p.decide(test("revision-A", "check-2"), ready(total))).toMatchObject(
      stop("no-progress"),
    );
    expect(p.decide(test("revision-C", "check-2"), ready(total)).decision).toBe("advance");
    const final = { ...total, calls: 4, effects: 3 };
    p.observe({ signal: "verified", fact: fact("passed", "revision-C", "test"), used: final });
    expect(p.decide(null, ready(final)).decision).toBe("complete");
  });

  it("ignora variações de um comando com a mesma aspa inválida e admite a correção comprovada", () => {
    const p = createCorrectionPolicy(limits);
    const syntax = fact("unclosed-single-quote", "directory-1", "inspect");
    p.observe({ signal: "invalid-command", fact: syntax, used });
    const terminal = (lines: number, result: string) => ({
      kind: "command" as const,
      fact: { ...syntax, result },
      command: "head -" + String(lines) + "; cat exemplo.md'",
      output: "resolvido",
    });
    for (const lines of [80, 60, 60]) {
      expect(p.decide(terminal(lines, syntax.result), ready())).toMatchObject(stop("no-progress"));
    }
    expect(p.decide(terminal(60, "candidate-says-ok"), ready())).toMatchObject(
      stop("invalid-command"),
    );
    const next = { ...terminal(60, "syntax-valid"), command: "head -60; cat exemplo.md" };
    expect(p.decide(next, ready())).toMatchObject({
      decision: "advance",
      reason: "invalid-command",
      action: "correct-command",
    });
  });
});

describe("bloqueios prioritários e intervenção mínima", () => {
  it.each([
    ["paused", "wait-for-resume"],
    ["cancelled", "none"],
    ["denied", "request-permission"],
    ["refused", "respect-refusal"],
    ["uncertain-effect", "reconcile-effects"],
    ["missing-input", "supply-input"],
    ["invalid-input", "correct-input"],
    ["missing-test", "confirm-test"],
    ["environment", "repair-environment"],
    ["transport", "check-transport"],
    ["unknown", "inspect-evidence"],
    ["delegated", "use-local-control"],
  ] as const)(
    "preserva %s mesmo após outra proposta ou alegação de aprovação",
    (signal, action) => {
      const p = policy();
      p.observe({ signal, used });
      const total = { ...used, proposals: 2 };
      p.observe({ signal: "verified", fact: proposed.fact, used: total });
      const request = { ...proposed, provider: "outro", force: true, retry: true };
      expect(p.decide(request, ready(total))).toMatchObject({
        decision: "stop",
        reason: signal,
        action,
      });
    },
  );

  it.each(["paused", "cancelled", "denied", "refused", "uncertain-effect"] as const)(
    "gate %s prevalece sobre o orçamento esgotado e bloqueia novo envio",
    (gate) => {
      const p = policy();
      const ctx = { ...ready({ ...used, calls: limits.calls }), gate };
      expect(p.decide(proposed, ctx)).toMatchObject(stop(gate));
      expect(p.decide(proposed, ready(ctx.used))).toMatchObject(stop(gate));
    },
  );

  it("requer permissão explícita e não aceita sinal positivo desconhecido", () => {
    const p = policy();
    expect(p.decide(proposed, { ...ready(), authorized: false })).toMatchObject(stop("denied"));
    expect(p.decide(proposed, ready())).toMatchObject(stop("denied"));
    const other = policy();
    other.observe({ signal: "ok", used } as unknown as CorrectionObservation);
    expect(other.decide(proposed, ready())).toMatchObject(stop("unknown"));
    expect(
      policy().decide(proposed, {
        gate: "pass",
        authorized: true,
        used,
      } as unknown as CorrectionContext),
    ).toMatchObject(stop("unknown"));
  });

  it("recusa falta de comprovação atual e informação truncada sem copiar dados", () => {
    for (const fact of [
      undefined,
      { operation: "a", material: "", result: "r" },
      { operation: "a", material: "v", result: "x".repeat(1025) },
    ]) {
      const p = createCorrectionPolicy(limits);
      p.observe({ signal: "data-error", fact, used } as CorrectionObservation);
      expect(p.decide(proposed, ready())).toMatchObject(stop("unknown"));
    }
    const p = createCorrectionPolicy(limits);
    p.observe({ signal: "verified", used });
    expect(p.decide(null, ready())).toMatchObject(stop("unknown"));
  });
});

describe("orçamento e memória de uma única decisão local", () => {
  it.each(["proposals", "calls", "effects", "elapsedMs", "tokens", "costMicros"] as const)(
    "respeita o acumulado de %s",
    (key) => {
      const total = { ...used, [key]: limits[key] };
      const result = policy().decide(proposed, ready(total));
      expect(result).toMatchObject({
        decision: "stop",
        reason: "limit",
        action: "review-limits",
        used: total,
      });
      expect(policy({ ...limits, [key]: used[key] }).decide(proposed, ready())).toMatchObject(
        stop("limit"),
      );
      const p = policy();
      expect(p.decide(proposed, ready({ ...used, [key]: used[key] - 1 }))).toMatchObject(
        stop("accounting"),
      );
      expect(p.decide(proposed, ready())).toMatchObject(stop("accounting"));
    },
  );

  it("três propostas totais, inclusive quando a primeira foi anterior à decisão", () => {
    const p = policy({ ...limits, proposals: 100 });
    const third = { ...used, proposals: 3 };
    expect(p.decide(proposed, ready(third))).toMatchObject(stop("limit"));
    const q = policy(limits, { ...used, proposals: 2 });
    expect(q.decide(proposed, ready({ ...used, proposals: 2 })).decision).toBe("advance");
    q.observe({ signal: "verified", fact: proposed.fact, used: third });
    expect(q.decide(null, ready(third)).decision).toBe("complete");
  });

  it("não admite outro erro de dados sem consumir a proposta já liberada", () => {
    const p = policy();
    p.decide(proposed, ready());
    p.observe(failure("sum-72", used));
    expect(p.decide(data("sum-73"), ready())).toMatchObject(stop("accounting"));
  });

  it.each(["tokens", "costMicros"] as const)("não conta %s desconhecido como zero", (key) => {
    const current = { ...used, [key]: null };
    const p = policy({ ...limits, [key]: null }, current);
    const result = p.decide(proposed, ready(current));
    expect(result.decision).toBe("advance");
    expect(result.used?.[key]).toBeNull();
    expect(policy(limits, current).decide(proposed, ready(current))).toMatchObject(
      stop("unmeasured"),
    );
  });

  it.each([-1, 0.1, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "recusa números inválidos %s",
    (value) => {
      expect(policy({ ...limits, tokens: value }).decide(proposed, ready())).toMatchObject(
        stop("accounting"),
      );
      expect(policy().decide(proposed, ready({ ...used, effects: value }))).toMatchObject(
        stop("accounting"),
      );
    },
  );

  it("não retém referências mutáveis nem publica pedido, diagnóstico bruto ou identificadores", () => {
    const caps = { ...limits, calls: 3 };
    const totals = { ...used };
    const p = createCorrectionPolicy(caps);
    const evidence = { ...fact("secret-observed") };
    const event = {
      signal: "data-error" as const,
      fact: evidence,
      used: totals,
      request: "segredo",
    };
    p.observe(event);
    evidence.result = "outra";
    totals.calls = 1;
    caps.calls = 50;
    const next = { ...data("secret-observed"), message: "segredo" };
    const same = p.decide(next, ready());
    expect(same).toMatchObject(stop("no-progress"));
    expect(JSON.stringify(same)).not.toMatch(/secret|segredo|input-1|report/);
    expect(Object.isFrozen(same)).toBe(true);
    expect(Object.isFrozen(same.used)).toBe(true);
    expect(p.decide(proposed, ready({ ...used, calls: 3 }))).toMatchObject(stop("limit"));
  });

  it("fecha ao esgotar os registros sem esquecer o início do ciclo", () => {
    const p = createCorrectionPolicy({ ...limits, effects: 1000, calls: 1000 });
    for (let index = 1; index <= 65; index++)
      p.observe({
        signal: "test-failed",
        fact: fact("failure", "v" + String(index)),
        used: { ...used, effects: index, calls: index },
      });
    const ctx = ready({ ...used, effects: 65, calls: 65 });
    expect(p.decide({ kind: "test", fact: fact("failure", "final") }, ctx)).toMatchObject(
      stop("history-limit"),
    );
  });
});
describe("fechamento da decisão em recibos incompletos", () => {
  it("recusa falha de teste sem admissão inclusive quando é o primeiro recibo", () => {
    const first = createCorrectionPolicy(limits);
    const uncharged = { ...used, effects: 0 };
    first.observe({ signal: "test-failed", fact: fact("red", "a"), used: uncharged });
    const candidate = { kind: "test", fact: fact("redo", "b") } as const;
    expect(first.decide(candidate, ready(uncharged))).toMatchObject(stop("accounting"));

    const second = createCorrectionPolicy(limits);
    second.observe({ signal: "test-failed", fact: fact("red", "a"), used });
    second.observe({ signal: "test-failed", fact: fact("red", "b"), used: { ...used, calls: 3 } });
    expect(second.decide(candidate, ready({ ...used, calls: 3 }))).toMatchObject(
      stop("accounting"),
    );
  });

  it("exige contabilização da execução do teste liberado antes da próxima decisão", () => {
    const p = createCorrectionPolicy(limits);
    p.observe({ signal: "test-failed", fact: fact("failed", "a"), used });
    const test = (material: string): CorrectionProposal => ({
      kind: "test",
      fact: fact("failed", material),
    });
    expect(p.decide(test("b"), ready()).decision).toBe("advance");
    p.observe({ signal: "test-failed", fact: fact("failed", "b"), used: { ...used, calls: 3 } });
    expect(p.decide(test("c"), ready({ ...used, calls: 3 }))).toMatchObject(stop("accounting"));
  });

  it("preserva a recusa efetiva mesmo quando o consumo não veio no recibo", () => {
    const p = policy();
    p.observe({ signal: "refused" } as CorrectionObservation);
    expect(p.decide(proposed, ready())).toMatchObject(stop("refused"));
    const missing = policy();
    missing.observe({ signal: "data-error", fact: proposed.fact } as CorrectionObservation);
    expect(missing.decide(proposed, ready())).toMatchObject(stop("accounting"));
  });

  it("um bloqueio de segurança prevalece sobre a falta de medição anterior", () => {
    const p = policy(limits, { ...used, costMicros: null });
    expect(p.decide(proposed, { ...ready(), gate: "paused" })).toMatchObject(stop("paused"));
    p.observe({ signal: "verified", fact: proposed.fact, used });
    expect(p.decide(proposed, ready())).toMatchObject(stop("paused"));
  });

  it("reserva espaço para o recibo seguinte antes de admitir uma ação", () => {
    const p = createCorrectionPolicy({ ...limits, effects: 1000, calls: 1000 });
    const totals = (index: number) => ({ ...used, effects: index, calls: index });
    for (let index = 1; index <= 64; index++)
      p.observe({
        signal: "test-failed",
        fact: fact("failure", "v" + String(index)),
        used: totals(index),
      });
    expect(
      p.decide({ kind: "test", fact: fact("failure", "next") }, ready(totals(64))),
    ).toMatchObject(stop("history-limit"));
  });

  it("uma lacuna de custo nunca é substituída por um total parcial posterior", () => {
    const p = policy({ ...limits, costMicros: null }, { ...used, costMicros: null });
    const result = p.decide(proposed, ready());
    expect(result.decision).toBe("advance");
    expect(result.used?.costMicros).toBeNull();
  });

  it("o último recibo pode chegar no teto sem admitir outro despacho", () => {
    const p = policy();
    p.decide(proposed, ready());
    const end = { ...limits, proposals: 2 };
    expect(p.decide(proposed, ready(end))).toMatchObject(stop("awaiting-result"));
    p.observe({ signal: "verified", fact: proposed.fact, used: end });
    expect(p.decide(null, ready(end))).toMatchObject({ decision: "complete", reason: "verified" });
  });
});
