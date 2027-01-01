import type { ActivityContext } from "../watch/activity.js";
import type { ActivityProducer } from "../watch/producer.js";

export interface ConversationActivity {
  readonly producer: ActivityProducer;
  readonly context?: ActivityContext | (() => ActivityContext);
}

export function turnActivity(_activity: ConversationActivity): never {
  throw new Error("not implemented: turnActivity");
}
