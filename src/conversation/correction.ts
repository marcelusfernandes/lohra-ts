import { createHash } from "node:crypto";
import { correctionBudget, type CorrectionUsage } from "./correction-budget.js";
export type { CorrectionUsage } from "./correction-budget.js";

// Identificadores estáveis e opacos fornecidos pelos verificadores do host.
export interface CorrectionFact {
  readonly operation: string;
  readonly material: string;
  readonly result: string;
}
export type CorrectionGate = keyof typeof gateActions;
export interface CorrectionObservation {
  readonly signal: CorrectionGate | "data-error" | "test-failed" | "invalid-command" | "verified";
  readonly fact?: CorrectionFact;
  readonly used: CorrectionUsage;
}
export interface CorrectionProposal {
  readonly kind: "data" | "test" | "command";
  readonly fact: CorrectionFact;
}
export interface CorrectionContext {
  readonly gate: "ready" | CorrectionGate;
  readonly authorized: boolean;
  readonly used: CorrectionUsage;
}
const gateActions = {
  cancelled: "none",
  refused: "respect-refusal",
  paused: "wait-for-resume",
  denied: "request-permission",
  "uncertain-effect": "reconcile-effects",
  transport: "check-transport",
  environment: "repair-environment",
  "missing-input": "supply-input",
  "invalid-input": "correct-input",
  "missing-test": "confirm-test",
  delegated: "use-local-control",
  unknown: "inspect-evidence",
} as const;
const actions = {
  ...gateActions,
  verified: "none",
  "data-error": "correct-data",
  "test-failed": "run-test",
  "invalid-command": "correct-command",
  accounting: "check-accounting",
  unmeasured: "check-accounting",
  limit: "review-limits",
  "history-limit": "review-limits",
  inconsistent: "inspect-evidence",
  scope: "check-scope",
  "awaiting-result": "wait-for-result",
  "no-progress": "supply-new-evidence",
} as const;

type Reason = keyof typeof actions;
type Kind = CorrectionProposal["kind"];
const repair = {
  "data-error": "data",
  "test-failed": "test",
  "invalid-command": "command",
} as const;

export interface CorrectionDecision {
  readonly decision: "stop" | "advance" | "complete";
  readonly reason: Reason;
  readonly action: (typeof actions)[Reason];
  readonly used: CorrectionUsage | null;
}

function id(value: unknown) {
  return typeof value === "string" && value.length <= 256 && /^[A-Za-z0-9_.:-]+$/u.test(value);
}

function digest(input: string) {
  return createHash("sha256").update(input).digest("hex");
}

// Só a versão verificada dos insumos justifica rodar o teste de novo.
// Já na proposta de dados, o valor conferido pode mudar sobre a mesma fonte.
function key(kind: Kind, fact: CorrectionFact) {
  const { operation, material, result } = fact;
  const version = digest(operation + "\0" + material);
  const attempt = kind === "test" ? version : digest(version + "\0" + result);
  return { operation: digest(operation), version, attempt };
}
type Key = ReturnType<typeof key>;

function valid(fact: CorrectionFact | undefined): fact is CorrectionFact {
  return !!fact && id(fact.operation) && id(fact.material) && id(fact.result);
}

function gate(value: CorrectionGate): CorrectionGate {
  return typeof value === "string" && Object.hasOwn(gateActions, value) ? value : "unknown";
}

const receiptLimit = 64;
// Uma instância por obrigação no turno. A reserva impede duas decisões
// favoráveis antes da observação correspondente.
export function createCorrectionPolicy(limits: CorrectionUsage) {
  const budget = correctionBudget(limits);
  const seen = new Set<string>();
  let observed = 0;
  let barrier: CorrectionGate | null = null;
  let blocked: Reason | null = null;
  let active: { signal: keyof typeof repair; kind: Kind; operation: string } | undefined;
  let pending: (Key & { effects: number }) | undefined;
  let complete = false;
  let lastProposal = 0;
  let lastTestEffect = 0;

  function observe({ signal, fact, used }: CorrectionObservation) {
    const fault = budget.record(used);
    if (barrier) return;
    if (
      signal !== "verified" &&
      signal !== "data-error" &&
      signal !== "test-failed" &&
      signal !== "invalid-command"
    ) {
      barrier = gate(signal);
      return;
    }
    if (blocked) return;
    if (fault) {
      blocked = fault;
      return;
    }
    if (++observed > receiptLimit) {
      blocked = "history-limit";
      return;
    }
    if (!valid(fact)) {
      blocked = "unknown";
      return;
    }
    const kind = signal === "verified" ? active?.kind : repair[signal];
    const entry = key(kind ?? "data", fact);
    if (
      complete ||
      (active && (active.kind !== kind || active.operation !== entry.operation)) ||
      (pending &&
        (pending.version !== entry.version ||
          (kind === "data" && pending.attempt !== entry.attempt)))
    ) {
      blocked = "inconsistent";
      return;
    }
    if (kind === "data") {
      if (used.proposals <= lastProposal) {
        blocked = "accounting";
        return;
      }
      lastProposal = used.proposals;
    } else {
      if (
        (kind === "test" && used.effects <= lastTestEffect) ||
        (pending && used.effects <= pending.effects)
      ) {
        blocked = "accounting";
        return;
      }
      if (kind === "test") lastTestEffect = used.effects;
    }
    pending = undefined;
    if (signal === "verified") {
      complete = true;
      return;
    }
    if (signal === "invalid-command" && fact.result === "syntax-valid") {
      blocked = "inconsistent";
      return;
    }
    active = { signal, kind: repair[signal], operation: entry.operation };
    seen.add(entry.attempt);
  }

  function decide(
    next: CorrectionProposal | null,
    { gate: status, authorized, used }: CorrectionContext,
  ): CorrectionDecision {
    function answer(reason: Reason, decision: CorrectionDecision["decision"] = "stop") {
      return Object.freeze({ decision, reason, action: actions[reason], used: budget.used });
    }
    const fault = budget.record(used);
    if (status !== "ready") barrier ??= gate(status);
    if (!Object.is(authorized, true)) barrier ??= "denied";
    if (barrier) return answer(barrier);
    blocked ??= fault;
    if (blocked) return answer(blocked);
    if (!active && !complete) return answer("unknown");
    if (pending) return answer("awaiting-result");
    if (budget.exhausted(active?.kind === "data", complete)) {
      blocked = "limit";
      return answer(blocked);
    }
    if (complete) return answer("verified", "complete");
    if (observed >= receiptLimit) return answer("history-limit");
    if (!active || !next || !valid(next.fact)) return answer("unknown");
    const entry = key(active.kind, next.fact);
    if (active.kind !== next.kind || active.operation !== entry.operation) return answer("scope");
    if (seen.has(entry.attempt)) return answer("no-progress");
    if (active.kind === "command" && next.fact.result !== "syntax-valid")
      return answer("invalid-command");
    seen.add(entry.attempt);
    pending = { ...entry, effects: used.effects };
    if (active.kind === "data") lastProposal = used.proposals;
    return answer(active.signal, "advance");
  }

  return Object.freeze({ observe, decide });
}
