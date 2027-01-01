import type { ActivityStoreOptions } from "./store.js";
import type { PublicActivity } from "./activity.js";

export class ActivityWriter {
  public constructor(_path: string, _options: ActivityStoreOptions & { capacity?: number }) {
    throw new Error("not implemented: ActivityWriter");
  }
  public get failure(): string | undefined {
    throw new Error("not implemented: failure");
  }
  public publish = (_event: PublicActivity): Promise<boolean> => {
    throw new Error("not implemented: publish");
  };
  public close(): void {
    throw new Error("not implemented: close");
  }
}
