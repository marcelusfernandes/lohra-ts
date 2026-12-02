// Issue #1009: the orchestrator-facing `learn` handler. A leaf never reaches
// it (`CHILD_EXCLUDED_TOOLS`). The bare registry keeps the fail-safe until
// `composeSessionTools` attaches a session inbox.
import { toolError, toolResult } from "../tools/envelope.js";
import type { ToolArguments } from "../tools/types.js";
import { appendLearnCandidate } from "./inbox.js";

export function createLearnToolHandler(options: {
  readonly home: string;
  readonly sessionId: () => string | null;
}): (args: ToolArguments) => string {
  return (args) => {
    let sessionId: string | null;
    try {
      sessionId = options.sessionId();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return toolError(`Not noted: the session could not be resolved (${message}).`, {
        reason: "invalid",
      });
    }
    if (sessionId === null || sessionId.length === 0) {
      return toolError("Not noted: this process has no session to attach the note to.", {
        reason: "invalid",
      });
    }
    try {
      const result = appendLearnCandidate({ home: options.home, sessionId, args });
      if (!result.ok) return toolError(result.refusal.message, { reason: result.refusal.reason });
      return toolResult({
        id: result.candidate.id,
        type: result.candidate.type,
        noted: result.noted,
        ...(result.candidate.learningId === undefined
          ? {}
          : { learningId: result.candidate.learningId }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return toolError(`Not noted: the inbox could not be written (${message}).`, {
        reason: "invalid",
      });
    }
  };
}
