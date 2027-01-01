export interface CapacityRequest {
  readonly id: string;
  readonly origin: string;
  readonly sequence: number;
  readonly kind: "http" | "tool";
  readonly eligible: boolean;
}

export interface CapacitySlot {
  readonly id: string;
  readonly state: "reserved" | "active" | "uncertain";
}

export interface CapacityRotation {
  readonly normal: readonly string[];
  readonly priority: readonly string[];
  readonly streak: number;
}

export interface CapacitySnapshot {
  readonly limit: number;
  readonly queue: readonly CapacityRequest[];
  readonly occupied: readonly CapacitySlot[];
  readonly rotation?: CapacityRotation;
}

export interface CapacityDecision {
  readonly selected: string | null;
  readonly rotation: CapacityRotation;
}

export function selectCapacity(
  _snapshot: CapacitySnapshot,
  _priorityOrigins: readonly string[] = [],
): CapacityDecision {
  throw new Error("not implemented: selectCapacity");
}
