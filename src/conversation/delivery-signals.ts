import type { ExecutedToolCall } from "./types.js";

export function deliverySignals(
  _calls: readonly Pick<ExecutedToolCall, "name" | "result">[],
): Readonly<Record<string, number>> {
  throw new Error("not implemented: deliverySignals");
}
