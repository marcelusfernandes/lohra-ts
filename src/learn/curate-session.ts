import { validSessionId } from "./inbox.js";
import { curateLearnings } from "./store.js";

/** A legacy or client-supplied session ID that cannot name an inbox is
 * already refused by the tool. Such a session has nothing to curate. */
export function curateSession(home: string, sessionId: string): void {
  if (validSessionId(sessionId)) curateLearnings(home, sessionId);
}
