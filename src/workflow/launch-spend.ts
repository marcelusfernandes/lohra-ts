import { LeaseHeartbeat, type TimerFactory } from "./durability.js";
import type { OwnershipStore } from "./service.js";

export function launchHeartbeatKey(runId: string, fence: number): string {
  return `${String(fence)}:${runId}`;
}

export function createLaunchHeartbeat(
  store: OwnershipStore,
  timerFactory: TimerFactory,
): LeaseHeartbeat {
  return new LeaseHeartbeat(
    (key) => {
      const separator = key.indexOf(":");
      const fence = Number(key.slice(0, separator));
      const runId = key.slice(separator + 1);
      // Check the fence and renew under the same write lock. A holder can
      // acquire the run again after expiry while an old callback is pending.
      return store.database
        .transaction(
          () =>
            store.locks.runFenceOf(runId) === fence &&
            store.locks.renewRunLease(runId, store.holder, store.ownershipOf().now, store.ttl),
        )
        .immediate();
    },
    { interval: store.ttl / 3, timerFactory },
  );
}

export function readLaunchSpend<T>(
  store: OwnershipStore,
  runId: string,
  fence: number,
  heartbeat: LeaseHeartbeat | undefined,
  warn: (message: string) => void,
  read: () => T,
): T {
  const key = launchHeartbeatKey(runId, fence);
  try {
    heartbeat?.start(key);
    return read();
  } catch (error) {
    releaseFailedLaunch(store, runId, fence, () => heartbeat?.stop(key), warn);
    throw error;
  }
}

function releaseFailedLaunch(
  store: OwnershipStore,
  runId: string,
  fence: number,
  stop: () => void,
  warn: (message: string) => void,
): void {
  const warnings: { message: string; cause?: unknown }[] = [];
  try {
    stop();
  } catch (cause) {
    warnings.push({ message: "heartbeat stop failed", cause });
  }
  try {
    const released = store.locks.releaseRunLeaseAtFence(runId, store.holder, fence);
    if (
      !released &&
      store.locks.runFenceOf(runId) === fence &&
      store.locks.runLeaseExpiry(runId, store.ownershipOf().now) !== null
    ) {
      warnings.push({ message: "lease release could not be confirmed" });
    }
  } catch (cause) {
    warnings.push({ message: "lease release failed", cause });
  }
  for (const { message, cause } of warnings) {
    const warning = `workflow: ${message} for run ${runId}`;
    try {
      warn(
        cause instanceof Error || typeof cause === "string"
          ? `${warning}: ${String(cause)}`
          : warning,
      );
    } catch (reportingError) {
      console.warn(warning, cause, reportingError);
    }
  }
}
