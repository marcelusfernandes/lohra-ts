import { isProxy } from "node:util/types";

/** Uso exclusivo no produtor antes da conversão do erro em texto. Consulte
 * somente dados próprios, sem acionar getters nem proxies. O registro já
 * consulta o nome do erro para compor seu envelope, inclusive de DOMException. */
export function observedFailure(
  error: unknown,
  signal: AbortSignal,
  abortError?: boolean,
): "cancelled" | "failed" {
  if (!signal.aborted) return "failed";
  if (abortError || Object.is(error, signal.reason)) return "cancelled";
  if (!error || typeof error !== "object" || isProxy(error)) return "failed";
  const name = Object.getOwnPropertyDescriptor(error, "name");
  const cause = Object.getOwnPropertyDescriptor(error, "cause");
  return (abortError === undefined && name?.value === "AbortError") ||
    (cause && Object.hasOwn(cause, "value") && Object.is(cause.value, signal.reason))
    ? "cancelled"
    : "failed";
}
