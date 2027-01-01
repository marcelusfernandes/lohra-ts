import type Database from "better-sqlite3";
import type { CapacityOptions, CapacityRepository } from "./capacity-repository.js";

export interface CapacityProfile {
  readonly revision: number;
  readonly ceiling: number | null;
  readonly producers: number;
  readonly queued: number;
  readonly reserved: number;
  readonly active: number;
  readonly uncertain: number;
}

export interface CapacityChange {
  apply(configured: unknown, prioritySessions?: readonly string[]): void;
  release(): boolean;
}

export interface CapacityProducer {
  readonly repo: CapacityRepository;
  readonly origin: string;
  close(): boolean;
}

export function readCapacityProfile(_db: Database.Database): CapacityProfile | null {
  throw new Error("not implemented: readCapacityProfile");
}

export function prepareCapacityChange(
  _db: Database.Database,
  _expected: CapacityProfile | number | null | undefined,
): CapacityChange {
  throw new Error("not implemented: prepareCapacityChange");
}

export function openCapacityProducer(
  _db: Database.Database,
  _configured: unknown,
  _rootSessionId: string,
  _options: Pick<CapacityOptions, "now" | "ttlMs"> = {},
): CapacityProducer {
  throw new Error("not implemented: openCapacityProducer");
}
