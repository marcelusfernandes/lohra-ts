import type { ActivityContext } from "../watch/activity.js";
import type { ActivityProducer } from "../watch/producer.js";

export interface DelegationActivity {
  readonly producer: ActivityProducer;
  readonly parent: () => Extract<ActivityContext, { relation: "root" }>;
}

export interface ChildActivity {
  readonly producer: ActivityProducer;
  readonly context: Extract<ActivityContext, { relation: "direct" }>;
}
