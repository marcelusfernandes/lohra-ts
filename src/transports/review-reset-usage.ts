import type { IncomingMessage } from "node:http";

import { reviewUsage } from "../review/invoke-wire.js";
import type { Usage } from "./types.js";

// O sinal é privado e pertence a uma tentativa. O corpo fica no leitor HTTP
// e a conta só recebe a medição. O erro original segue pelo caminho normal.
const measurements = new WeakMap<AbortSignal, Usage | null>();

export function observeReviewResetUsage(signal: AbortSignal | undefined): () => Usage | null {
  if (signal === undefined) return () => null;
  measurements.set(signal, null);
  return () => {
    const usage = measurements.get(signal) ?? null;
    measurements.delete(signal);
    return usage;
  };
}

export function captureReviewResetUsage(
  signal: AbortSignal | undefined,
  response: IncomingMessage,
  error: unknown,
  chunks: readonly Uint8Array[],
): void {
  if (signal === undefined || signal.aborted || !measurements.has(signal)) return;
  const status = response.statusCode ?? 0;
  if (
    response.complete ||
    response.headers["content-length"] === undefined ||
    status < 200 ||
    status >= 300 ||
    chunks.length === 0 ||
    !(error instanceof Error) ||
    ((error as NodeJS.ErrnoException).code !== "ECONNRESET" && error.message !== "aborted")
  ) {
    return;
  }
  measurements.set(signal, reviewUsage(Buffer.concat(chunks), true));
}
