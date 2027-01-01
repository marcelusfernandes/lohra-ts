import { isProxy } from "node:util/types";

import type { RouteChannel } from "./route-override.js";
import { isResumeIdentity, MAX_RESUME_STEPS, type ResumeStep } from "./resume-identity.js";

export type ResumeApproval = Readonly<{
  runId: string;
  stepId: string;
  from: string | null;
  to: string | null;
}> &
  (
    | { readonly field: "route"; readonly source: RouteChannel }
    | { readonly field: "evidence"; readonly source: "new_evidence" }
  );

interface Change {
  readonly stepId: string | null;
  readonly field: keyof ResumeStep | "runId" | "origin" | "order";
  readonly source: ResumeApproval["source"] | null;
}

export interface ResumeComparison {
  readonly status: "equivalent" | "adapted" | "diverged" | "insufficient";
  readonly reason: string | null;
  readonly changes: readonly Change[];
  readonly affected: readonly string[];
}

function validDigest(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && /^[a-f0-9]+$/u.test(value);
}

// O host envia apenas o resultado de sua própria validação. Nunca procuramos
// estes campos na decisão, no material da ferramenta ou no texto do modelo.
function validApproval(value: unknown): value is ResumeApproval {
  if (value === null || typeof value !== "object" || isProxy(value)) return false;
  const fields = ["field", "source", "stepId", "runId", "from", "to"];
  if (
    !fields.every((field) => Object.getOwnPropertyDescriptor(value, field)?.value !== undefined) ||
    Object.keys(value).length !== fields.length
  )
    return false;
  const { runId, stepId, from, to, field, source } = value as Record<string, unknown>;
  return (
    validDigest(runId) &&
    validDigest(stepId) &&
    (from === null || validDigest(from)) &&
    (to === null || validDigest(to)) &&
    ((field === "route" && (source === "operator" || source === "route_envelope")) ||
      (field === "evidence" && source === "new_evidence"))
  );
}

function approvalsByStep(
  approvals: readonly ResumeApproval[],
): ReadonlyMap<string, ResumeApproval> | null {
  if (isProxy(approvals) || !Array.isArray(approvals) || approvals.length > 2 * MAX_RESUME_STEPS)
    return null;
  const result = new Map<string, ResumeApproval>();
  for (let i = 0; i < approvals.length; i++) {
    const grant: unknown = Object.getOwnPropertyDescriptor(approvals, i)?.value;
    if (!validApproval(grant)) return null;
    const key = grant.stepId + grant.field;
    if (result.has(key)) return null;
    result.set(key, grant);
  }
  return result;
}

function authorization(
  grant: ResumeApproval | undefined,
  runId: string,
  from: string | null,
  to: string | null,
): Change["source"] {
  if (!grant || grant.runId !== runId || grant.from !== from || grant.to !== to) return null;
  // Sem pino não há pivô. Remover uma evidência nunca é apresentar uma nova.
  if (to === null || (grant.field === "route" && from === null)) return null;
  return grant.source;
}

function movedSteps(
  before: readonly ResumeStep[],
  after: readonly ResumeStep[],
): ReadonlySet<string> {
  // Uma inserção não muda a ordem relativa das outras operações. Registre as
  // duas pontas de cada inversão, mesmo se uma delas manteve o mesmo índice.
  const positions = new Map(after.map((step, i) => [step.stepId, i]));
  const seen = new Map<string, number>();
  const moved = new Set<string>();
  for (const { stepId } of before) {
    const index = positions.get(stepId);
    if (index === undefined) continue;
    for (const [earlier, position] of seen) {
      if (position > index) {
        moved.add(earlier);
        moved.add(stepId);
      }
    }
    seen.set(stepId, index);
  }
  return moved;
}

function affectedSteps(
  before: readonly ResumeStep[],
  after: readonly ResumeStep[],
  changes: readonly Change[],
): readonly string[] {
  const all = [...before, ...after];
  const ids = new Set(all.map((step) => step.stepId));
  const affected = new Set<string>();
  for (const change of changes) {
    if (change.stepId === null) return [...ids];
    affected.add(change.stepId);
  }
  // União das arestas antigas e novas, inclusive em remoção de etapa.
  const dependents = new Map<string, string[]>();
  for (const { stepId, dependsOn } of all) {
    for (const id of dependsOn) {
      const children = dependents.get(id) ?? [];
      children.push(stepId);
      dependents.set(id, children);
    }
  }
  const pending = [...affected];
  for (const id of pending) {
    for (const child of dependents.get(id) ?? []) {
      if (affected.has(child)) continue;
      affected.add(child);
      pending.push(child);
    }
  }
  return [...ids].filter((id) => affected.has(id));
}

function insufficient(reason: string): ResumeComparison {
  return Object.freeze({
    status: "insufficient",
    reason,
    changes: Object.freeze([]),
    affected: Object.freeze([]),
  });
}

/**
 * Recebe somente registros construídos pelo host atual. Uma projeção pública
 * reconstruída por JSON não é prova de origem. Autorizações valem por campo
 * e transição, não para a operação inteira. A aplicação de política continua
 * no host (pivotResume, orçamento e validação de entregas).
 */
export function compareResumeIdentities(
  before: unknown,
  after: unknown,
  approvals: readonly ResumeApproval[] = [],
): ResumeComparison {
  if (!isResumeIdentity(before) || !isResumeIdentity(after))
    return insufficient("invalid_identity");
  const grants = approvalsByStep(approvals);
  if (!grants) return insufficient("invalid_approvals");
  const changes: Change[] = [];
  const add = (
    stepId: string | null,
    field: Change["field"],
    source: Change["source"] = null,
  ): void => {
    changes.push(Object.freeze({ stepId, field, source }));
  };
  const prior = new Map(before.steps.map((step) => [step.stepId, step]));
  const next = new Map(after.steps.map((step) => [step.stepId, step]));
  const moved = movedSteps(before.steps, after.steps);
  if (before.runId !== after.runId) add(null, "runId");
  if (before.origin !== after.origin) add(null, "origin");
  for (const [id, step] of prior) {
    const candidate = next.get(id);
    if (!candidate) {
      add(id, "stepId");
      continue;
    }
    if (moved.has(id)) add(id, "order");
    for (const field of [
      "childId",
      "attempt",
      "obligation",
      "operation",
      "tool",
      "parameters",
      "destination",
      "permissions",
    ] as const)
      if (step[field] !== candidate[field]) add(id, field);
    if (
      step.dependsOn.length !== candidate.dependsOn.length ||
      step.dependsOn.some((dep, i) => dep !== candidate.dependsOn[i])
    )
      add(id, "dependsOn");
    for (const field of ["route", "evidence"] as const) {
      if (before.sameMaterial(after, id, field)) continue;
      const source = authorization(
        grants.get(id + field),
        before.runId,
        step[field],
        candidate[field],
      );
      add(id, field, source);
    }
  }
  for (const id of next.keys()) if (!prior.has(id)) add(id, "stepId");
  const status =
    changes.length === 0
      ? "equivalent"
      : changes.some((change) => change.source === null)
        ? "diverged"
        : "adapted";
  return Object.freeze({
    status,
    reason: null,
    changes: Object.freeze(changes),
    affected: Object.freeze(affectedSteps(before.steps, after.steps, changes)),
  });
}
