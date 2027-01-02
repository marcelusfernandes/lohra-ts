import { systemPromptText } from "../context/system-prompt.js";
import { estimatePartialUsage } from "../context/token-estimate.js";
import { emptyPartialStream, StreamAbortedError } from "../transports/index.js";
import type { ModelRequest } from "./types.js";

/** A reorientação também estima a entrada de uma tentativa interrompida sem
 * trechos. O cancelamento externo só estima quando o adaptador trouxe um parcial. */
export function estimateInterruptedUsage(
  error: unknown,
  request: ModelRequest,
  interruption: "cancel" | "steer",
) {
  const partial = error instanceof StreamAbortedError ? error.partial : null;
  if (partial === null && interruption === "cancel") return null;
  return estimatePartialUsage(partial ?? emptyPartialStream, {
    system: systemPromptText(request.system),
    messages: request.messages,
    tools: request.tools,
  });
}
