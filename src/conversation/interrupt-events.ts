import { isProxy } from "node:util/types";
import { StreamAbortedError } from "../transports/index.js";

// Read through a function so TS doesn't narrow across the preflight await.
export function signalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/**
 * Issue #518 (M16-S3, ADR 0005): narrow, deliberately NOT "any failure while
 * aborted" (contra-assertion, `conversation-runtime.test.ts`). Recognizes
 * exactly the shapes an in-flight abort can throw: `StreamAbortedError`
 * (native path), a raw `AbortError` (fetcher path), or `.cause === signal.
 * reason` (defense in depth). `signalAborted` gates all three.
 */
export function isAbortOf(error: unknown, signal: AbortSignal): boolean {
  if (!signalAborted(signal)) return false;
  if (error instanceof StreamAbortedError) return true;
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || error.cause === signal.reason;
}

/** Issue #520 (M16-S5, ADR 0005): the abort REASON `interruptSource`'s armed
 * hook passes to its own per-call `AbortController` — never thrown, never
 * surfaced to a caller; only ever read back through `call.signal.aborted`
 * below to tell a steer-driven interrupt apart from the outer `signal`'s
 * own external cancel (which keeps taking precedence, S3). */
export class SteerInterrupt extends Error {
  override readonly name = "SteerInterrupt";
}

/** Nos pontos em que o laço apenas propaga o erro, a observação também
 * deve preservá-lo. Leia só dados próprios, sem acionar getters nem proxies. */
export function observedFailure(error: unknown, signal: AbortSignal): "cancelled" | "failed" {
  if (!signal.aborted) return "failed";
  if (error === signal.reason) return "cancelled";
  if (!error || typeof error !== "object" || isProxy(error)) return "failed";
  const name = Object.getOwnPropertyDescriptor(error, "name");
  const cause = Object.getOwnPropertyDescriptor(error, "cause");
  return name?.value === "AbortError" || cause?.value === signal.reason ? "cancelled" : "failed";
}
