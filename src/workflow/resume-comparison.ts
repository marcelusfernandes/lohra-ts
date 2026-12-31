import type { RouteChannel } from "./route-override.js";
import type { ResumeStep } from "./resume-identity.js";

export type ResumeApproval = Readonly<{
  runId: string;
  stepId: string;
  from: string | null;
  to: string | null;
}> &
  (
    | { readonly field: "route"; readonly source: RouteChannel }
    | { readonly field: "evidence"; readonly source: "new_evidence" }
  );

interface Change {
  readonly stepId: string | null;
  readonly field: keyof ResumeStep | "runId" | "order";
  readonly source: ResumeApproval["source"] | null;
}

interface ResumeComparison {
  readonly status: "equivalent" | "adapted" | "diverged" | "insufficient";
  readonly reason: string | null;
  readonly changes: readonly Change[];
  readonly affected: readonly string[];
}

export function compareResumeIdentities(
  _before: unknown,
  _after: unknown,
  _approvals: readonly ResumeApproval[] = [],
): ResumeComparison {
  throw new Error("not implemented: compareResumeIdentities");
}
