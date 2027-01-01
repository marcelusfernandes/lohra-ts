import type { CandidateOptions } from "./candidate.js";

export interface ComparisonOptions extends CandidateOptions {
  command: string;
  timeoutMs: number;
  control: { expected: string; defective: string };
}

interface Version {
  readonly status:
    | "passed"
    | "failed"
    | "insufficient"
    | "infrastructure"
    | "interrupted"
    | "inconsistent"
    | "skipped";
  readonly gap: string | null;
  readonly exitCode: number | null;
  readonly elapsedMs: number;
  readonly attempts: number;
  readonly residues: number | null;
  readonly outputBytes: number | null;
}

interface Receipt {
  readonly verdict: "preserved" | "fixed" | "preexisting" | "regression" | "inconclusive";
  readonly commandSha256: string;
  readonly authorizationSha256: string;
  readonly base: Version;
  readonly candidate: Version;
}

interface Comparison {
  readonly base: string;
  readonly candidate: string;
  run(): Promise<Receipt>;
  verify(): Promise<Receipt>;
  cleanup(): Promise<void>;
}

function unimplemented(): never {
  throw new Error("not implemented: authorizeCandidate");
}
export function authorizeCandidate(_options: ComparisonOptions): Promise<Comparison> {
  return Promise.resolve().then(unimplemented);
}
