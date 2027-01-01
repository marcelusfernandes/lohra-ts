export interface ReviewLimits {
  readonly deadlineMs: number;
  readonly maxInFlight: number;
  readonly maxCalls: number;
  readonly maxRounds: number;
  readonly tokens?: { readonly cap: number; readonly mode: "estimated" | "required" };
  readonly costMicros?: { readonly cap: number; readonly mode: "estimated" | "required" };
}

export interface ReviewSpend {
  readonly calls: number;
  readonly rounds: number;
  readonly knownTokens: number;
  readonly estimatedCostMicros: number;
  readonly callsWithoutTokens: number;
  readonly callsWithoutCost: number;
}

export interface ReviewQuote {
  readonly rounds: 0 | 1;
  readonly tokens: number | null;
  readonly costMicros: number | null;
}

export interface ReviewMeasurement {
  readonly tokens: number | null;
  readonly costMicros: number | null;
}

export interface ReviewReservation {
  send(): boolean;
  finish(usage: ReviewMeasurement | null): void;
}

export class ReviewBudget {
  constructor(limits: ReviewLimits, prior: ReviewSpend) {
    void limits;
    void prior;
  }

  reserve(_quote: ReviewQuote): ReviewReservation | null {
    throw new Error("not implemented: reserve");
  }

  snapshot(): { used: ReviewSpend; inFlight: number; reserved: ReviewQuote } {
    throw new Error("not implemented: snapshot");
  }
}
