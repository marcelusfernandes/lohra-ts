// #1315 — identificadores criados pelo host, separados dos dados do provedor.
type Scope =
  | "origin"
  | "profile"
  | "session"
  | "turn"
  | "task"
  | "agent"
  | "attempt"
  | "call"
  | "run"
  | "segment"
  | "step";

export class ActivityId<K extends Scope> {
  public constructor(public readonly kind: K) {}
}

export const ACTIVITY_EVENT_BYTES = 1024;

export function projectActivity(_input: unknown): Readonly<Record<string, unknown>> {
  throw new Error("not implemented: projectActivity");
}
