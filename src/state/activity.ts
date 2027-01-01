import type Database from "better-sqlite3";
import type { PublicActivity } from "../watch/activity.js";
interface Query {
  readonly now?: () => number;
  readonly session?: string;
  readonly after?: number;
  readonly limit?: number;
}
interface Snapshot {
  generation: string;
  position: number;
  next: number;
  more: boolean;
  gap: boolean;
  stateDropped: number;
  state: {
    event: PublicActivity;
    startedAtMs: number | null;
    status: "open" | "ended" | "no_signal";
  }[];
  events: PublicActivity[];
}
export function readActivity(_db: Database.Database, _query: Query = {}): Snapshot {
  throw new Error("not implemented: readActivity");
}
