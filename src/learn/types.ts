// Issue #1009 (slice A of #949). Caps are the learn tool's per-session limits:
// over a cap is refused, never truncated. `used` does not consume the note cap.
// Host curation, `<learned>`, and `lohra learn` are #1010 and do not live here.

export const LEARN_TYPES = Object.freeze(["lesson", "fact", "correction", "used"] as const);

export type LearnType = (typeof LEARN_TYPES)[number];

export const LEARN_CAPS = Object.freeze({
  notesPerSession: 8,
  usedPerSession: 32,
  textBytes: 1000,
});

/** A learning id slice B will mint (`L-` plus 12 lowercase hex digits). */
export const LEARNING_ID = /^L-[0-9a-f]{12}$/;

const LEARN_TYPE_SET: ReadonlySet<string> = new Set(LEARN_TYPES);

export function isLearnType(value: unknown): value is LearnType {
  return typeof value === "string" && LEARN_TYPE_SET.has(value);
}

export interface LearnCandidate {
  readonly id: string;
  readonly type: LearnType;
  readonly text: string;
  readonly notedAt: string;
  readonly learningId?: string;
}

export interface LearnInbox {
  readonly version: 1;
  readonly sessionId: string;
  readonly candidates: readonly LearnCandidate[];
}

export type LearnReason =
  "secret_shape" | "invisible_unicode" | "too_many" | "too_large" | "invalid";

export interface LearnRefusal {
  readonly reason: LearnReason;
  readonly message: string;
}
