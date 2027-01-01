import type { ActivityContext, ActivityFact, PublicActivity } from "./activity.js";

export interface ActivityProducerOptions {
  readonly publish: (event: PublicActivity) => unknown;
  readonly now?: () => number;
}

export class ActivityProducer {
  public constructor(_options: ActivityProducerOptions) {
    throw new Error("not implemented: ActivityProducer");
  }

  public get failure(): PublicActivity | undefined {
    throw new Error("not implemented: failure");
  }

  public emit(_context: ActivityContext, _fact: ActivityFact): void {
    throw new Error("not implemented: emit");
  }
}
