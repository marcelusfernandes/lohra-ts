type Threshold = { readonly cap: number; readonly mode: "estimated" | "required" };

export interface ReviewLimits {
  readonly deadlineMs: number;
  readonly maxInFlight: number;
  readonly maxCalls: number;
  readonly maxRounds: number;
  readonly tokens?: Threshold;
  readonly costMicros?: Threshold;
}

export interface ReviewSpend {
  readonly calls: number;
  readonly rounds: number;
  readonly knownTokens: number;
  readonly estimatedCostMicros: number;
  readonly callsWithoutTokens: number;
  readonly callsWithoutCost: number;
}

export interface ReviewQuote extends ReviewMeasurement {
  readonly rounds: 0 | 1;
}

export interface ReviewMeasurement {
  readonly tokens: number | null;
  readonly costMicros: number | null;
}

export interface ReviewReservation {
  send(): boolean;
  observe?(usage: ReviewMeasurement): void;
  finish(
    usage: ReviewMeasurement | null,
    confirmed?: boolean,
    outcome?: "completed" | "failed" | "cancelled",
  ): void;
}

export type ReviewBudgetDenial = "timeout" | "budget" | "unverifiable";
export interface ReviewAttemptBudget {
  remainingMs(): number;
  denial(quote: ReviewQuote): ReviewBudgetDenial | null;
  reserve(quote: ReviewQuote): ReviewReservation | null;
  measuredDenial(): ReviewBudgetDenial | null;
}
type Pending = { readonly quote: ReviewQuote; sent: boolean };

function count(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function threshold(value: Threshold | undefined): Threshold | undefined {
  if (value === undefined) return undefined;
  if (!count(value.cap) || !["required", "estimated"].includes(value.mode))
    throw new Error("REVIEW_LIMITS");
  return { ...value };
}

function sum(a: number | null, b: number | null): number | null {
  if (a === null || b === null || !count(a) || !count(b)) return null;
  return count(a + b) ? a + b : null;
}

export interface ReviewCapacity {
  readonly used: ReviewSpend;
  readonly inFlight: number;
  readonly reserved: ReviewMeasurement & {
    readonly calls: number;
    readonly rounds: number;
  };
}

export function reviewAdmissionDenial(
  limits: ReviewLimits,
  { used, inFlight, reserved }: ReviewCapacity,
  quote: ReviewQuote,
  now: number,
): ReviewBudgetDenial | null {
  if (now >= limits.deadlineMs) return "timeout";
  if (
    ![0, 1].includes(quote.rounds) ||
    inFlight >= limits.maxInFlight ||
    used.calls + reserved.calls >= limits.maxCalls ||
    used.rounds + reserved.rounds + quote.rounds > limits.maxRounds
  )
    return "budget";
  const tokens =
    used.callsWithoutTokens > 0 ? null : sum(sum(used.knownTokens, reserved.tokens), quote.tokens);
  const cost =
    used.callsWithoutCost > 0
      ? null
      : sum(sum(used.estimatedCostMicros, reserved.costMicros), quote.costMicros);
  if (
    (limits.tokens && (tokens === null || limits.tokens.mode === "required")) ||
    (limits.costMicros && (cost === null || limits.costMicros.mode === "required"))
  )
    return "unverifiable";
  if (
    (limits.tokens && tokens !== null && tokens > limits.tokens.cap) ||
    (limits.costMicros && cost !== null && cost > limits.costMicros.cap)
  )
    return "budget";
  return null;
}

export function reviewMeasuredDenial(
  tokens: ReviewLimits["tokens"],
  cost: ReviewLimits["costMicros"],
  used: ReviewSpend,
): ReviewBudgetDenial | null {
  if ((tokens && used.callsWithoutTokens > 0) || (cost && used.callsWithoutCost > 0))
    return "unverifiable";
  if ((tokens && used.knownTokens > tokens.cap) || (cost && used.estimatedCostMicros > cost.cap))
    return "budget";
  return null;
}

export class ReviewBudget {
  readonly #deadlineMs: number;
  readonly #maxInFlight: number;
  readonly #maxCalls: number;
  readonly #maxRounds: number;
  readonly #tokens: Threshold | undefined;
  readonly #cost: Threshold | undefined;
  readonly #pending = new Set<Pending>();
  #unconfirmed = 0;
  #used: ReviewSpend;

  constructor(limits: ReviewLimits, prior: ReviewSpend) {
    const { deadlineMs, maxInFlight, maxCalls, maxRounds } = limits;
    if (
      ![
        deadlineMs,
        maxInFlight,
        maxCalls,
        maxRounds,
        prior.calls,
        prior.rounds,
        prior.knownTokens,
        prior.estimatedCostMicros,
        prior.callsWithoutTokens,
        prior.callsWithoutCost,
      ].every(count) ||
      prior.callsWithoutTokens > prior.calls ||
      prior.callsWithoutCost > prior.calls
    )
      throw new Error("REVIEW_LIMITS");
    this.#deadlineMs = deadlineMs;
    this.#maxInFlight = maxInFlight;
    this.#maxCalls = maxCalls;
    this.#maxRounds = maxRounds;
    this.#tokens = threshold(limits.tokens);
    this.#cost = threshold(limits.costMicros);
    this.#used = {
      calls: prior.calls,
      rounds: prior.rounds,
      knownTokens: prior.knownTokens,
      estimatedCostMicros: prior.estimatedCostMicros,
      callsWithoutTokens: prior.callsWithoutTokens,
      callsWithoutCost: prior.callsWithoutCost,
    };
  }

  remainingMs(): number {
    return Math.max(0, this.#deadlineMs - Date.now());
  }

  #reservations(except?: Pending) {
    let calls = 0;
    let rounds = 0;
    let tokens: number | null = 0;
    let costMicros: number | null = 0;
    for (const pending of this.#pending) {
      if (pending === except) continue;
      if (!pending.sent) {
        calls++;
        rounds += pending.quote.rounds;
      }
      tokens = sum(tokens, pending.quote.tokens);
      costMicros = sum(costMicros, pending.quote.costMicros);
    }
    return { calls, rounds, tokens, costMicros };
  }

  #inFlight(): number {
    return this.#pending.size + this.#unconfirmed;
  }

  denial(quote: ReviewQuote): ReviewBudgetDenial | null {
    return this.#check(quote);
  }

  #check(quote: ReviewQuote, own?: Pending): ReviewBudgetDenial | null {
    return reviewAdmissionDenial(
      {
        deadlineMs: this.#deadlineMs,
        maxInFlight: this.#maxInFlight,
        maxCalls: this.#maxCalls,
        maxRounds: this.#maxRounds,
        ...(this.#tokens && { tokens: this.#tokens }),
        ...(this.#cost && { costMicros: this.#cost }),
      },
      {
        used: this.#used,
        inFlight: this.#inFlight() - (own ? 1 : 0),
        reserved: this.#reservations(own),
      },
      quote,
      Date.now(),
    );
  }

  reserve(quote: ReviewQuote): ReviewReservation | null {
    if (this.denial(quote) !== null) return null;
    const pending: Pending = { quote: { ...quote }, sent: false };
    this.#pending.add(pending);
    return {
      send: (): boolean => {
        if (
          pending.sent ||
          !this.#pending.has(pending) ||
          this.#check(pending.quote, pending) !== null
        )
          return false;
        pending.sent = true;
        this.#used = {
          ...this.#used,
          calls: this.#used.calls + 1,
          rounds: this.#used.rounds + pending.quote.rounds,
        };
        return true;
      },
      finish: (usage, confirmed = true): void => {
        if (!this.#pending.delete(pending) || !pending.sent) return;
        const tokens = sum(this.#used.knownTokens, usage?.tokens ?? null);
        const cost = sum(this.#used.estimatedCostMicros, usage?.costMicros ?? null);
        this.#used = {
          ...this.#used,
          knownTokens: tokens ?? this.#used.knownTokens,
          estimatedCostMicros: cost ?? this.#used.estimatedCostMicros,
          callsWithoutTokens: this.#used.callsWithoutTokens + (tokens === null ? 1 : 0),
          callsWithoutCost: this.#used.callsWithoutCost + (cost === null ? 1 : 0),
        };
        if (!confirmed) this.#unconfirmed++;
      },
    };
  }

  measuredDenial(): ReviewBudgetDenial | null {
    return reviewMeasuredDenial(this.#tokens, this.#cost, this.#used);
  }

  snapshot() {
    return {
      used: { ...this.#used },
      inFlight: this.#inFlight(),
      reserved: this.#reservations(),
      unconfirmed: this.#unconfirmed,
      limits: {
        deadlineMs: this.#deadlineMs,
        maxCalls: this.#maxCalls,
        maxRounds: this.#maxRounds,
        maxInFlight: this.#maxInFlight,
        tokens: this.#tokens ? { ...this.#tokens } : null,
        costMicros: this.#cost ? { ...this.#cost } : null,
      },
    };
  }
}
