export interface CandidateOptions {
  source: string;
  tempRoot: string;
  reference: string;
  scope: readonly string[];
  limits?: Partial<{ maxFiles: number; maxFileBytes: number; maxBytes: number; timeoutMs: number }>;
  signal?: AbortSignal;
}

export interface PreparedCandidate {
  readonly base: string;
  readonly candidate: string;
  readonly index: readonly { path: string; mode: string; oid: string }[];
  readonly receipt: {
    reference: string;
    scopeSha256: string;
    indexSha256: string;
    baseSha256: string;
    candidateSha256: string;
    sourceSha256: string;
  };
  verify(): Promise<void>;
  cleanup(): Promise<void>;
}

export function prepareCandidate(_options: CandidateOptions): Promise<PreparedCandidate> {
  throw new Error("not implemented: prepareCandidate");
}
