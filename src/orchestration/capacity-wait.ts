import { setTimeout as pause } from "node:timers/promises";
import type { CapacityRepository, CapacityTicket } from "../state/capacity-repository.js";

export interface CapacityWait {
  readonly attempts: number;
  readonly intervalMs: number;
  readonly signal?: AbortSignal;
  readonly check?: () => void;
}

/** Só para um ticket em fila. true entrega a reserva ao host, que ainda
 * precisa revalidar a ação, chamar begin/start ou cancelar. */
export async function waitForCapacity(
  repo: CapacityRepository,
  ticket: CapacityTicket,
  { attempts, intervalMs, signal, check }: CapacityWait,
): Promise<boolean> {
  try {
    if (
      !Number.isInteger(attempts) ||
      attempts < 1 ||
      attempts > 120 ||
      !Number.isInteger(intervalMs) ||
      intervalMs < 1 ||
      intervalMs > 1000
    ) {
      throw new Error("CAPACITY_WAIT_INVALID");
    }
    for (let i = 0; i < attempts && !signal?.aborted; i++) {
      if (i > 0) {
        await pause(intervalMs, undefined, { signal });
        if (signal?.aborted) break;
        check?.();
        if (!repo.renewQueued(ticket)) break;
      }
      if (repo.reserve(ticket)) return true;
    }
  } catch (error) {
    if (!(signal?.aborted && error instanceof Error && error.name === "AbortError")) {
      try {
        repo.cancelQueued(ticket);
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "CAPACITY_WAIT_CLEANUP_FAILED", {
          cause: cleanup,
        });
      }
      throw error;
    }
  }
  repo.cancelQueued(ticket);
  return false;
}
