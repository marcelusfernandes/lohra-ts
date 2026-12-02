// Issue #1009: which session a `learn` call belongs to. Chat has one id for
// the process. The dashboard has one tool registry for every session, so the
// id has to travel with the turn — a shared "newest session" would put an
// older turn's note in the newer inbox.
import { AsyncLocalStorage } from "node:async_hooks";

const learnSession = new AsyncLocalStorage<string>();

/** The session id of the turn currently running on this async path, if one was bound. */
export function currentLearnSessionId(): string | null {
  const id = learnSession.getStore();
  return id === undefined || id.length === 0 ? null : id;
}

/** Run `body` as `sessionId`'s turn. Concurrent turns keep their own id. */
export function runWithLearnSession<T>(sessionId: string, body: () => T): T {
  return learnSession.run(sessionId, body);
}
