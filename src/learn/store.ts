import type { LearnType } from "./types.js";

export interface Learning {
  readonly id: string;
  readonly type: Exclude<LearnType, "used">;
  readonly text: string;
  readonly sessionId: string;
  readonly notedAt: string;
}

export function curateLearnings(_home: string, _sessionId: string): void {
  throw new Error("not implemented: curateLearnings");
}
export function listLearnings(_home: string): readonly Learning[] {
  throw new Error("not implemented: listLearnings");
}
export function retireLearning(_home: string, _id: string): boolean {
  throw new Error("not implemented: retireLearning");
}
