import type Database from "better-sqlite3";
import type { ActivityId, PublicActivity } from "./activity.js";

interface Retention {
  readonly maxItems: number;
  readonly maxAgeMs: number;
  readonly maxBytes: number;
}

export interface ActivityStoreOptions {
  readonly profile: ActivityId<"profile">;
  readonly history?: Partial<Retention>;
  readonly state?: Partial<Retention>;
  readonly now?: () => number;
  readonly leaseMs?: number;
}

export class ActivityStore {
  public constructor(_db: Database.Database, _options: ActivityStoreOptions) {
    throw new Error("not implemented: ActivityStore");
  }
  public append(_batch: readonly PublicActivity[]): { accepted: number; position: number } {
    throw new Error("not implemented: append");
  }
  public heartbeat(): void {
    throw new Error("not implemented: heartbeat");
  }
  public close(): void {
    throw new Error("not implemented: close");
  }
}
