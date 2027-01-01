import type { CapacityRepository } from "../state/capacity-repository.js";
import type { CapacityWait } from "./capacity-wait.js";

export interface CapacityContext {
  readonly repo: CapacityRepository;
  readonly origin: string;
  readonly canStart: () => boolean;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
  readonly wait?: Omit<CapacityWait, "signal">;
}
