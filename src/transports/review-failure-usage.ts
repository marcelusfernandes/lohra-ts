import type { IncomingMessage } from "node:http";

import { reviewUsage } from "../review/invoke-wire.js";
import type { Usage } from "./types.js";

// O sinal é privado e pertence a uma tentativa. O corpo fica no leitor HTTP
// e a conta só recebe a medição. O erro original segue pelo caminho normal.
const measurements = new WeakMap<AbortSignal, Usage | null>();

export function observeReviewFailureUsage(signal: AbortSignal | undefined): () => Usage | null {
  if (signal === undefined) return () => null;
  measurements.set(signal, null);
  return () => {
    const usage = measurements.get(signal) ?? null;
    measurements.delete(signal);
    return usage;
  };
}

function canCapture(
  signal: AbortSignal | undefined,
  response: IncomingMessage,
): signal is AbortSignal {
  if (signal === undefined || signal.aborted || measurements.get(signal) !== null) return false;
  const status = response.statusCode ?? 0;
  return status >= 200 && status < 300;
}

export function captureReviewResetUsage(
  signal: AbortSignal | undefined,
  response: IncomingMessage,
  error: unknown,
  chunks: readonly Uint8Array[],
): void {
  if (!canCapture(signal, response)) return;
  if (
    response.complete ||
    response.headers["content-length"] === undefined ||
    chunks.length === 0 ||
    !(error instanceof Error) ||
    ((error as NodeJS.ErrnoException).code !== "ECONNRESET" && error.message !== "aborted")
  ) {
    return;
  }
  measurements.set(signal, reviewUsage(Buffer.concat(chunks), true));
}

export function captureReviewLimitUsage(
  signal: AbortSignal | undefined,
  response: IncomingMessage,
  chunks: readonly Uint8Array[],
  crossingChunk: Uint8Array,
  remainingBytes: number,
): void {
  if (!canCapture(signal, response)) return;
  // O quadro pode terminar dentro do limite no mesmo bloco que o excede.
  const prefix = Buffer.concat([...chunks, crossingChunk.subarray(0, remainingBytes)]);
  measurements.set(signal, reviewUsage(prefix, true));
}
