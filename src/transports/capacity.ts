import {
  mergeCapacity,
  runCapacityAction,
  type CapacityContext,
} from "../orchestration/capacity-action.js";
import type { ChatHttpPort, ChatHttpRequest } from "./types.js";

/** Ponto único de admissão: cada post, após o eventual backoff, inclusive
 * em fallback ou cliente auxiliar. Não altera corpo, rota nem cabeçalhos. */
class CapacityPort implements ChatHttpPort {
  constructor(
    readonly http: ChatHttpPort,
    readonly context: CapacityContext,
  ) {}

  post(request: ChatHttpRequest) {
    const { signal: parent } = this.context;
    const signal =
      request.signal && parent
        ? AbortSignal.any([parent, request.signal])
        : (request.signal ?? parent);
    const attempt = signal === undefined ? this.context : { ...this.context, signal };
    return runCapacityAction(attempt, "http", (track) =>
      this.http.post(
        signal === undefined || signal === request.signal ? request : { ...request, signal },
        track,
      ),
    );
  }

  close() {
    return this.http.close?.();
  }
}

export function capacityHttpPort(
  http: ChatHttpPort,
  capacity: CapacityContext | undefined,
  open: () => boolean,
): ChatHttpPort {
  if (capacity === undefined) return http;
  const current = http instanceof CapacityPort ? http : undefined;
  return new CapacityPort(
    current?.http ?? http,
    mergeCapacity(capacity, current?.context, { canStart: open }),
  );
}
