import type { readActivity } from "../state/activity.js";

export interface ActivityReadOptions {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly session?: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly now?: () => number;
}

export type ActivityPage = Omit<ReturnType<typeof readActivity>, "generation"> & {
  readonly cursor: string;
};

export class ActivityReadError extends Error {
  public constructor(public readonly reason: string) {
    super("activity: " + reason);
  }
}

export function readProfileActivity(_options: ActivityReadOptions): ActivityPage | null {
  throw new Error("not implemented: readProfileActivity");
}

export function followProfileActivity(
  _options: ActivityReadOptions & { readonly signal: AbortSignal; readonly intervalMs?: number },
): AsyncGenerator<ActivityPage | null, void> {
  throw new Error("not implemented: followProfileActivity");
}
