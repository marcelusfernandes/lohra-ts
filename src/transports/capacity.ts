import { runCapacityAction, type CapacityContext } from "../orchestration/capacity-action.js";
import type { ChatHttpPort } from "./types.js";

/** Ponto único de admissão: cada post, após o eventual backoff, inclusive
 * em fallback ou cliente auxiliar. Não altera corpo, rota nem cabeçalhos. */
export function capacityHttpPort(
  http: ChatHttpPort,
  capacity: CapacityContext | undefined,
  open: () => boolean,
): ChatHttpPort {
  if (capacity === undefined) return http;
  return {
    post(request) {
      const { signal: parent } = capacity;
      const signal =
        request.signal && parent
          ? AbortSignal.any([parent, request.signal])
          : (request.signal ?? parent);
      const context = {
        ...capacity,
        ...(signal === undefined ? {} : { signal }),
        canStart: () => open() && capacity.canStart(),
      };
      return runCapacityAction(context, "http", (track) =>
        http.post(
          signal === undefined || signal === request.signal ? request : { ...request, signal },
          track,
        ),
      );
    },
    close: () => http.close?.(),
  };
}
