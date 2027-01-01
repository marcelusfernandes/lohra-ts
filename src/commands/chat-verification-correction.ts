import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import {
  createCorrectionPolicy,
  type CorrectionDecision,
  type CorrectionFact,
  type CorrectionGate,
  type CorrectionProposal,
  type CorrectionUsage,
} from "../conversation/correction.js";
import { estimateCost } from "../pricing/index.js";
import { addUsage } from "../conversation/usage.js";
import type { NormalizedResponse, Usage } from "../transports/index.js";

type Policy = ReturnType<typeof createCorrectionPolicy>;
type Repair = "data-error" | "test-failed" | "invalid-command";
type Kind = CorrectionProposal["kind"];

export function correctionEffects(raw: unknown): number {
  if (raw === undefined) return Number.MAX_SAFE_INTEGER;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1)
    throw new Error("CHAT_VERIFY_CORRECTION_EFFECT_LIMIT");
  return raw;
}

export class ChatCorrection {
  readonly #start = performance.now();
  readonly #policies = new Map<Kind, Policy>();
  readonly #failedTests = new Set<string>();
  #decision: CorrectionDecision | undefined;
  #failure: string | null = null;
  #calling = 0;
  #usage: Usage | null = null;
  #missingUsage = false;
  #active: Kind | undefined;
  #advisory: CorrectionDecision | undefined;
  pricing?: Parameters<typeof estimateCost>[1];

  constructor(
    private readonly usageCounts: () => Pick<CorrectionUsage, "proposals" | "effects">,
    private readonly limits: CorrectionUsage,
  ) {}

  get decision() {
    return this.#failure ? this.#decision : (this.#advisory ?? this.#decision);
  }

  get failure() {
    return this.#failure;
  }

  get exhaustedEffects() {
    return this.used.effects >= this.limits.effects;
  }

  get active() {
    return this.#active;
  }

  get used(): CorrectionUsage {
    const usage = this.#missingUsage ? null : this.#usage;
    const cost = this.pricing && usage ? estimateCost(usage, this.pricing) : null;
    return {
      ...this.usageCounts(),
      calls: this.#calling,
      elapsedMs: Math.max(0, Math.floor(performance.now() - this.#start)),
      tokens:
        usage === null
          ? null
          : usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens,
      costMicros: cost ? Math.ceil(cost.usd * 1_000_000) : null,
    };
  }

  started() {
    this.#calling++;
  }

  interrupted(cancelled: boolean) {
    this.#missingUsage = true;
    if (cancelled) this.signal("cancelled");
    else if (this.#active) this.stop("transport", "CHAT_VERIFY_CORRECTION_TRANSPORT");
    else this.signal("transport");
  }

  response(response: NormalizedResponse) {
    this.#missingUsage ||= response.usage === null;
    this.#usage = addUsage(this.#usage, response.usage);
    if (response.finishReason === "pause") this.stop("paused", "CHAT_CORRECTION_PAUSED");
    else if (response.finishReason === "content_filter")
      this.stop("refused", "CHAT_CORRECTION_REFUSED");
    else if (response.finishReason === "length") this.signal("transport");
  }

  #policy(kind: Kind) {
    const prior = this.#policies.get(kind);
    if (prior) return prior;
    const policy = createCorrectionPolicy(this.limits);
    this.#policies.set(kind, policy);
    return policy;
  }

  observe(kind: Kind, signal: Repair, fact: CorrectionFact) {
    if (this.#failure) return;
    this.#active = kind;
    if (kind === "test" && !this.#failedTests.has(fact.material)) {
      if (this.#failedTests.size >= 64) {
        this.#decision = Object.freeze({
          decision: "stop",
          reason: "history-limit",
          action: "review-limits",
          used: this.used,
        });
        this.#failure = "CHAT_CORRECTION_STOPPED";
        return;
      }
      this.#failedTests.add(fact.material);
    }
    const used = this.used;
    this.#policy(kind).observe({ signal, fact, used });
    if (kind === "test" && this.exhaustedEffects) this.mayReserve();
  }

  allow(kind: Kind, fact: CorrectionFact, authorized: boolean) {
    if (this.#failure) return false;
    const used = this.used;
    if (kind === "test" && this.#active === undefined) {
      if (this.#failedTests.has(fact.material)) {
        this.#decision = Object.freeze({
          decision: "stop",
          reason: "no-progress",
          action: "supply-new-evidence",
          used,
        });
        this.#failure = "CHAT_CORRECTION_STOPPED";
        return false;
      }
      if (this.#failedTests.size >= 64) {
        this.#decision = Object.freeze({
          decision: "stop",
          reason: "history-limit",
          action: "review-limits",
          used,
        });
        this.#failure = "CHAT_CORRECTION_STOPPED";
        return false;
      }
    }
    if (this.#active === undefined) return true;
    const decision = this.#policy(this.#active).decide(
      { kind, fact },
      { gate: "ready", authorized, used },
    );
    if (decision.decision === "advance") return true;
    this.#decision = decision;
    this.#failure = "CHAT_CORRECTION_STOPPED";
    return false;
  }

  verified(kind: Kind, fact: CorrectionFact) {
    if (this.#active !== kind || this.#failure) return;
    const used = this.used;
    const policy = this.#policy(kind);
    policy.observe({ signal: "verified", fact, used });
    const answer = policy.decide(null, { gate: "ready", authorized: true, used });
    if (answer.decision !== "complete") {
      this.#decision = answer;
      this.#failure = "CHAT_CORRECTION_STOPPED";
      return;
    }
    this.#decision = answer;
    this.#advisory = undefined;
    this.#active = undefined;
    this.#policies.delete(kind);
  }

  mayReserve() {
    if (this.#failure) return false;
    if (!this.exhaustedEffects) return true;
    this.#decision = Object.freeze({
      decision: "stop",
      reason: "limit",
      action: "review-limits",
      used: this.used,
    });
    this.#failure = "CHAT_CORRECTION_STOPPED";
    return false;
  }

  reportTestFailure() {
    if (this.#failure || this.#active !== "test") return;
    this.#advisory = Object.freeze({
      decision: "stop",
      reason: "test-failed",
      action: "run-test",
      used: this.used,
    });
  }

  signal(gate: CorrectionGate) {
    if (this.#failure) return;
    const used = this.used;
    const policy = createCorrectionPolicy(this.limits);
    this.#advisory = policy.decide(null, { gate, authorized: true, used });
  }

  stop(gate: CorrectionGate, error: string) {
    if (this.#failure) return;
    this.signal(gate);
    this.#decision = this.#advisory;
    this.#failure = error;
  }
}

// Only the same system shell as the executor, with startup files disabled,
// in a bounded parse-only invocation. Compound commands remain opaque.
export function checkedShellSyntax(command: unknown, useMacShell: boolean) {
  if (
    typeof command !== "string" ||
    command.length === 0 ||
    command.length > 4096 ||
    /[\0\r\n;&|<>`$(){}\\]/u.test(command) ||
    (!useMacShell &&
      ((process.env.SHELL ?? "/bin/sh") !== "/bin/sh" || process.platform === "win32"))
  )
    return null;
  const result = spawnSync("/bin/sh", ["-n", "-c", "(" + command + "\n)"], {
    env: {},
    stdio: "ignore",
    timeout: 500,
  });
  if (result.error || result.signal) return null;
  if (result.status === 0) return "syntax-valid";
  return result.status === 2 ? "syntax-invalid" : null;
}
