import type { ResumeBuildResult } from "./resume-identity.js";
import type { TierMap } from "./tiers.js";

export function buildWorkflowIdentity(_input: {
  readonly row: Readonly<Record<string, unknown>>;
  readonly tiers: TierMap;
  readonly authorizationJson: string;
}): ResumeBuildResult {
  throw new Error("not implemented: buildWorkflowIdentity");
}
