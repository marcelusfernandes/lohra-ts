// Issue #1009: stub so the red proof fails at runtime, not at compile time.
export const LEARN_CAPS = Object.freeze({
  notesPerSession: 8,
  usedPerSession: 32,
  textBytes: 1000,
});

export const LEARN_DESCRIPTION =
  "Record one durable note a later session can reuse. lesson: a general way to do this kind of work. fact: a stable fact about the world the work touches. correction: something you believed that is wrong. used: a learning you were given that helped (pass its id). Call it for an observation that would still help next time. Do not call it for a secret, a one-off fact about this case, or anything already in the template or the skill. A secret or an invisible character is refused. At most 8 notes per session (32 used marks); text at most 1000 bytes.";

export interface LearnCandidate {
  readonly id: string;
  readonly type: string;
  readonly text: string;
  readonly notedAt: string;
  readonly learningId?: string;
}

export interface LearnInbox {
  readonly version: 1;
  readonly sessionId: string;
  readonly candidates: readonly LearnCandidate[];
}

export function createLearnToolHandler(_options: {
  readonly home: string;
  readonly sessionId: () => string | null;
}): (args: Readonly<Record<string, unknown>>) => string {
  throw new Error("not implemented: createLearnToolHandler");
}

export function readLearnCandidates(_home: string, _sessionId: string): LearnInbox {
  throw new Error("not implemented: readLearnCandidates");
}
