import type { TemplateLifecycle } from "./template-lifecycle.js";
import type { RunTemplateOrigin } from "./template-run.js";
import type { JsonRecord } from "./types.js";

export interface Revision extends RunTemplateOrigin {
  readonly meta: JsonRecord;
}
export interface Recommendation {
  readonly lifecycle: TemplateLifecycle;
  readonly fallback?: RunTemplateOrigin;
  readonly fallback_error?: string;
}

export function recommendRevision(
  _current: Revision,
  _lookup: (ref: string) => Revision,
  _read: (revision: Revision) => TemplateLifecycle,
): Recommendation {
  throw new Error("not implemented: recommendRevision");
}
