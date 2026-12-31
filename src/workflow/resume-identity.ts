export interface ResumeStep {
  readonly stepId: string;
  readonly childId: string;
  readonly attempt: number;
  readonly obligation: string;
  readonly operation: string;
  readonly tool: string;
  readonly parameters: string;
  readonly destination: string;
  readonly permissions: string;
  readonly dependsOn: readonly string[];
  readonly route: string | null;
  readonly evidence: string | null;
}

export interface ResumeIdentity {
  readonly version: 1;
  readonly runId: string;
  readonly steps: readonly ResumeStep[];
}

type BuildResult =
  | { readonly ok: true; readonly identity: ResumeIdentity }
  | { readonly ok: false; readonly reason: string; readonly stepId: string | null };

export function buildResumeIdentity(_raw: unknown): BuildResult {
  throw new Error("not implemented: buildResumeIdentity");
}
