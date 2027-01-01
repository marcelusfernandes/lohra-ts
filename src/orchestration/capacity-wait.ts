import { setTimeout as pause } from "node:timers/promises";
import type { CapacityRepository, CapacityTicket } from "../state/capacity-repository.js";

export interface CapacityWait {
  readonly attempts: number;
  readonly intervalMs: number;
  readonly signal?: AbortSignal;
  readonly check?: () => void;
  /** Informada apenas se a operação de retirada lançar. Um false é normal. */
  readonly onCleanupFailure?: () => void;
}

function cancelQueued(
  repo: CapacityRepository,
  ticket: CapacityTicket,
  onCleanupFailure?: () => void,
): void {
  try {
    repo.cancelQueued(ticket);
  } catch (error) {
    if (!onCleanupFailure) throw error;
    onCleanupFailure();
  }
}

/** Só para um ticket em fila. true entrega a reserva ao host, que ainda
 * precisa revalidar a ação, chamar begin/start ou cancelar. */
export async function waitForCapacity(
  repo: CapacityRepository,
  ticket: CapacityTicket,
  { attempts, intervalMs, signal, check, onCleanupFailure }: CapacityWait,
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
        try {
          await pause(intervalMs, undefined, { signal });
        } catch (error) {
          if (signal?.aborted && error instanceof Error && error.name === "AbortError") break;
          throw error;
        }
        if (signal?.aborted) break;
        check?.();
        if (!repo.renewQueued(ticket)) break;
      }
      if (repo.reserve(ticket)) return true;
    }
  } catch (error) {
    try {
      cancelQueued(repo, ticket, onCleanupFailure);
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "CAPACITY_WAIT_CLEANUP_FAILED", {
        cause: cleanup,
      });
    }
    throw error;
  }
  cancelQueued(repo, ticket, onCleanupFailure);
  return false;
}
