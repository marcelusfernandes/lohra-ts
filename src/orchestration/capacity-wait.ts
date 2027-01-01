import type { CapacityRepository, CapacityTicket } from "../state/capacity-repository.js";

export interface CapacityWait {
  readonly attempts: number;
  readonly intervalMs: number;
  readonly signal?: AbortSignal;
}

export function waitForCapacity(
  _repo: CapacityRepository,
  _ticket: CapacityTicket,
  _options: CapacityWait,
): Promise<boolean> {
  throw new Error("not implemented: waitForCapacity");
}
