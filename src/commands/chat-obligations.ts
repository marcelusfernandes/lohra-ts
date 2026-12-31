import type { Verification } from "./chat-verification.js";

export interface ObligationEvidence {
  readonly id: string;
}

interface Plan {
  verifier(id: string): Verification;
  evidence(id: string, batch: number): ObligationEvidence;
  blocked(id: string): ObligationEvidence;
  snapshot(): object;
}

export function loadObligations(
  _cwd: string,
  _source: string,
  _task: { id: string; revision: string },
): Plan {
  throw new Error("not implemented: loadObligations");
}

export function evaluateObligations(
  _snapshot: object,
  _evidence: readonly unknown[],
): { status: string; obligations: readonly { id: string; status: string }[] } {
  throw new Error("not implemented: evaluateObligations");
}
