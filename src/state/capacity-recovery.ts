export type CapacityScope = "process" | "external";

export interface CapacityReceipt {
  readonly tag: string;
  readonly generation: number;
  readonly secret: string;
}

export interface CapacityRecovery {
  readonly tag: string;
  readonly generation: number;
  readonly owner: string;
  readonly pid: number | null;
  readonly phase: string;
  readonly scope: CapacityScope | null;
  readonly cause: string | null;
  readonly reason: string;
  readonly next: string;
}

export function recover(): never {
  throw new Error("not implemented: recover");
}
