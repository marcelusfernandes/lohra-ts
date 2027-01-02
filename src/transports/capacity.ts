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
    return this.admit(request);
  }

  admit(request: ChatHttpRequest, onPost?: () => void) {
    const { signal: parent } = this.context;
    const signal =
      request.signal && parent
        ? AbortSignal.any([parent, request.signal])
        : (request.signal ?? parent);
    const attempt = signal === undefined ? this.context : { ...this.context, signal };
    return runCapacityAction(attempt, "http", (track) => {
      onPost?.();
      return this.http.post(
        signal === undefined || signal === request.signal ? request : { ...request, signal },
        track,
      );
    });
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

// O aviso é local e só ocorre depois do último veto de capacidade. Não
// trafega no pedido nem confunde uma falha de baixa com uma negativa.
export function postChat(http: ChatHttpPort, request: ChatHttpRequest, onPost?: () => void) {
  if (http instanceof CapacityPort) return http.admit(request, onPost);
  onPost?.();
  return http.post(request);
}
