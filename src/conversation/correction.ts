export interface CorrectionUsage {
  readonly proposals: number;
  readonly calls: number;
  readonly effects: number;
  readonly elapsedMs: number;
  readonly tokens: number | null;
  readonly costMicros: number | null;
}
export interface CorrectionFact {
  readonly operation: string;
  readonly material: string;
  readonly result: string;
}
export type CorrectionGate =
  | "cancelled"
  | "refused"
  | "paused"
  | "denied"
  | "uncertain-effect"
  | "transport"
  | "environment"
  | "missing-input"
  | "invalid-input"
  | "missing-test"
  | "delegated"
  | "unknown";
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
interface Decision {
  readonly decision: "stop" | "advance" | "complete";
  readonly reason: string;
  readonly action: string;
  readonly used: CorrectionUsage | null;
}
interface Policy {
  observe(event: CorrectionObservation): void;
  decide(next: CorrectionProposal | null, context: CorrectionContext): Decision;
}

export function createCorrectionPolicy(_limits: CorrectionUsage): Policy {
  throw new Error("not implemented: createCorrectionPolicy");
}
