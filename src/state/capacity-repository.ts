import type Database from "better-sqlite3";
import type { CapacityRequest, CapacitySlot } from "../orchestration/capacity-policy.js";

export type CapacityAction = Pick<CapacityRequest, "id" | "origin" | "kind">;
export interface CapacityTicket extends CapacityAction {
  readonly generation: number;
  readonly tag: string;
}

export type CapacityStatus = "queued" | CapacitySlot["state"];

export interface CapacityOptions {
  readonly now?: () => number;
  readonly ttlMs?: number;
  readonly priorityOrigins?: () => readonly string[];
}

export class CapacityRepository {
  public constructor(
    _database: Database.Database,
    _configured: unknown,
    _options: CapacityOptions = {},
  ) {
    throw new Error("not implemented: CapacityRepository");
  }
  public enqueue(_action: CapacityAction | CapacityTicket): CapacityTicket {
    throw new Error("not implemented: enqueue");
  }
  public reserve(_ticket: CapacityTicket): boolean {
    throw new Error("not implemented: reserve");
  }
  public start(_ticket: CapacityTicket): boolean {
    throw new Error("not implemented: start");
  }
  public renew(_ticket: CapacityTicket): boolean {
    throw new Error("not implemented: renew");
  }
  public cancel(_ticket: CapacityTicket): boolean {
    throw new Error("not implemented: cancel");
  }
  public complete(_ticket: CapacityTicket): boolean {
    throw new Error("not implemented: complete");
  }
  public uncertain(_ticket: CapacityTicket): boolean {
    throw new Error("not implemented: uncertain");
  }
  public status(_ticket: CapacityTicket): CapacityStatus | null {
    throw new Error("not implemented: status");
  }
}
