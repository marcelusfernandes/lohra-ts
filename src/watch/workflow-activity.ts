import type { SpawnConfig } from "../orchestration/core.js";
import type { DelegationActivity } from "../orchestration/delegation-activity.js";
import type { WorkflowEvent } from "../workflow/engine-contract.js";
import type { ActivityContext } from "./activity.js";
import type { ActivityProducer } from "./producer.js";

export class WorkflowActivity {
  constructor(_host: DelegationActivity) {
    throw new Error("not implemented: WorkflowActivity");
  }

  public observe(_onEvent?: (event: WorkflowEvent) => void): (event: WorkflowEvent) => void {
    throw new Error("not implemented: observe");
  }

  public child(
    _config: SpawnConfig,
    _subId: string,
  ): { producer: ActivityProducer; context: ActivityContext } | undefined {
    throw new Error("not implemented: child");
  }
}
