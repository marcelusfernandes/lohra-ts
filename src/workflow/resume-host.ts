import type { ResumeBuildResult } from "./resume-identity.js";
import type { SandboxPolicy } from "./sandbox.js";
import type { TierMap } from "./tiers.js";
import type { JsonRecord } from "./types.js";

export interface ResumeHostScope {
  readonly sessionId: string;
  readonly home: string;
  readonly policy: SandboxPolicy;
  readonly toolNames: readonly string[];
}

export function buildHostWorkflowIdentity(_input: {
  readonly row: JsonRecord;
  readonly tiers: TierMap;
  readonly host: ResumeHostScope;
}): ResumeBuildResult {
  throw new Error("not implemented: buildHostWorkflowIdentity");
}
