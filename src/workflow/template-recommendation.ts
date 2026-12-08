import { record } from "./schema-nodes.js";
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

/** A recommendation is advice for a new launch. Never mutate the library,
 * change an explicit launch, or redirect an existing run on resume. */
export function recommendRevision(
  current: Revision,
  lookup: (ref: string) => Revision,
  read: (revision: Revision) => TemplateLifecycle,
): Recommendation {
  const lifecycle = read(current);
  if (lifecycle.state !== "demoted") return { lifecycle };
  const visited = new Set([current.ref]);
  let child = current;
  for (let depth = 0; depth < 16; depth++) {
    const link = record(child.meta.origin)?.revises;
    if (link === undefined || link === null) return { lifecycle };
    const edge = record(link);
    if (
      !edge ||
      Object.keys(edge).length !== 2 ||
      typeof edge.ref !== "string" ||
      typeof edge.hash !== "string" ||
      !/^[a-f0-9]{64}$/u.test(edge.hash)
    ) {
      return { lifecycle, fallback_error: "invalid_link" };
    }
    if (visited.has(edge.ref)) return { lifecycle, fallback_error: "cycle" };
    visited.add(edge.ref);
    // The library loader checks the ref before opening the file and
    // validates the current spec, including literal nested dependencies.
    try {
      child = lookup(edge.ref);
    } catch (error) {
      return { lifecycle, fallback_error: error instanceof Error ? error.message : String(error) };
    }
    if (child.ref !== edge.ref || child.hash !== edge.hash)
      return { lifecycle, fallback_error: "hash_mismatch" };
    if (read(child).state === "active")
      return { lifecycle, fallback: { ref: child.ref, hash: child.hash } };
  }
  return { lifecycle, fallback_error: "depth_limit" };
}
