import { DEFAULT_MAX_FANOUT } from "./budget.js";
import {
  digest,
  isRecord,
  readDecision,
  ResumeInputError,
  type ResumeFault,
} from "./resume-identity-json.js";

export const MAX_RESUME_STEPS = DEFAULT_MAX_FANOUT;

export interface ResumeStep {
  readonly stepId: string;
  readonly childId: string;
  readonly attempt: number;
  readonly obligation: string;
  readonly operation: string;
  readonly tool: string;
  readonly parameters: string;
  readonly destination: string;
  readonly permissions: string;
  readonly dependsOn: readonly string[];
  readonly route: string | null;
  readonly evidence: string | null;
}

export interface ResumeIdentity {
  readonly version: 1;
  readonly runId: string;
  readonly steps: readonly ResumeStep[];
}

export type ResumeBuildResult =
  | { readonly ok: true; readonly identity: ResumeIdentity }
  | { readonly ok: false; readonly reason: ResumeFault; readonly stepId: string | null };

const STEP_KEYS = [
  "stepId",
  "childId",
  "attempt",
  "obligation",
  "operation",
  "tool",
  "parameters",
  "destination",
  "permissions",
  "dependsOn",
  "route",
];

function record(value: unknown, keys: readonly string[]): Readonly<Record<string, unknown>> {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(value, key))
  )
    throw new ResumeInputError("invalid_decision");
  return value;
}

function list(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new ResumeInputError("invalid_decision");
  if (value.length > MAX_RESUME_STEPS) throw new ResumeInputError("limit");
  return value;
}

function named(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function identifier(field: string, value: unknown): string {
  if (!named(value) || value !== value.trim()) throw new ResumeInputError("invalid_decision");
  return digest(field, value);
}

function validRoute(value: unknown): boolean {
  if (value === null) return true;
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length > 0 &&
    keys.every((key) => (key === "provider" || key === "model") && named(value[key]))
  );
}

function plannedStep(value: unknown): ResumeStep {
  const row = record(value, STEP_KEYS);
  const stepId = identifier("stepId", row.stepId);
  const childId = identifier("childId", row.childId);
  const { attempt, obligation, operation, tool, parameters, destination, permissions, route } = row;
  if (
    typeof attempt !== "number" ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1 ||
    !named(obligation) ||
    !named(operation) ||
    !(tool === null || named(tool)) ||
    !(destination === null || named(destination)) ||
    !(Array.isArray(permissions) || isRecord(permissions)) ||
    !validRoute(route)
  )
    throw new ResumeInputError("invalid_decision", stepId);
  const dependsOn = list(row.dependsOn)
    .map((dep) => identifier("stepId", dep))
    .sort();
  if (new Set(dependsOn).size !== dependsOn.length) throw new ResumeInputError("collision", stepId);
  return {
    stepId,
    childId,
    attempt,
    dependsOn: Object.freeze(dependsOn),
    obligation: digest("obligation", obligation),
    operation: digest("operation", operation),
    tool: digest("tool", tool),
    parameters: digest("parameters", parameters),
    destination: digest("destination", destination),
    permissions: digest("permissions", permissions),
    route: route === null ? null : digest("route", route),
    evidence: null,
  };
}

function validateGraph(steps: readonly ResumeStep[]): ReadonlyMap<string, ResumeStep> {
  const nodes = new Map<string, ResumeStep>();
  const children = new Set<string>();
  for (const step of steps) {
    if (nodes.has(step.stepId) || children.has(step.childId))
      throw new ResumeInputError("collision", step.stepId);
    nodes.set(step.stepId, step);
    children.add(step.childId);
  }
  const active = new Set<string>();
  const done = new Set<string>();
  function visit(step: ResumeStep): void {
    if (done.has(step.stepId)) return;
    if (active.has(step.stepId)) throw new ResumeInputError("cycle", step.stepId);
    active.add(step.stepId);
    for (const id of step.dependsOn) {
      const dependency = nodes.get(id);
      if (!dependency) throw new ResumeInputError("missing_reference", step.stepId);
      visit(dependency);
    }
    active.delete(step.stepId);
    done.add(step.stepId);
  }
  steps.forEach(visit);
  return nodes;
}

function completions(
  runId: string,
  nodes: ReadonlyMap<string, ResumeStep>,
  values: readonly unknown[],
): ReadonlyMap<string, string> {
  const results = new Map<string, string>();
  for (const value of values) {
    const row = record(value, ["runId", "stepId", "childId", "attempt", "evidence"]);
    const stepId = identifier("stepId", row.stepId);
    const step = nodes.get(stepId);
    if (!step) throw new ResumeInputError("missing_reference", stepId);
    if (results.has(stepId)) throw new ResumeInputError("collision", stepId);
    if (
      identifier("runId", row.runId) !== runId ||
      identifier("childId", row.childId) !== step.childId ||
      row.attempt !== step.attempt ||
      !named(row.evidence) ||
      !step.dependsOn.every((id) => results.has(id))
    )
      throw new ResumeInputError("invalid_completion", stepId);
    results.set(stepId, digest("evidence", row.evidence));
  }
  return results;
}

// O vínculo de uma autorização inclui escopo e tentativa. Comparamos os digests
// de conteúdo em separado para não inventar uma troca de rota ao trocar o filho.
class HostIdentity implements ResumeIdentity {
  readonly version = 1;
  readonly runId: string;
  readonly steps: readonly ResumeStep[];
  readonly #materials = new Map<string, Pick<ResumeStep, "route" | "evidence">>();

  constructor(raw: unknown) {
    const input = record(readDecision(raw), ["version", "runId", "steps", "completions"]);
    if (input.version !== this.version) throw new ResumeInputError("version");
    this.runId = identifier("runId", input.runId);
    const steps = list(input.steps).map(plannedStep);
    if (steps.length === 0) throw new ResumeInputError("invalid_decision");
    const results = completions(this.runId, validateGraph(steps), list(input.completions));
    this.steps = Object.freeze(
      steps.map((step) => {
        const evidence = results.get(step.stepId) ?? null;
        this.#materials.set(step.stepId, { route: step.route, evidence });
        const scope = [
          this.runId,
          step.stepId,
          step.childId,
          step.attempt,
          step.obligation,
          step.operation,
          step.tool,
          step.parameters,
          step.destination,
          step.permissions,
          step.dependsOn,
        ];
        return Object.freeze({
          ...step,
          route: step.route === null ? null : digest("route_binding", [scope, step.route]),
          evidence: evidence === null ? null : digest("evidence_binding", [scope, evidence]),
        });
      }),
    );
    Object.freeze(this);
  }

  static valid(value: unknown): value is HostIdentity {
    return value !== null && typeof value === "object" && #materials in value;
  }

  sameMaterial(other: HostIdentity, stepId: string, field: "route" | "evidence"): boolean {
    return this.#materials.get(stepId)?.[field] === other.#materials.get(stepId)?.[field];
  }
}

Object.freeze(HostIdentity.prototype);
export function isResumeIdentity(value: unknown): value is HostIdentity {
  return HostIdentity.valid(value);
}

/**
 * Entrada confiável montada pelo host, em JSON original (sem passagem por
 * loadsOr/JSON.parse). Cada etapa descreve uma decisão antes do despacho.
 * O host resolve permissões, rota e parâmetros e confere o material de cada
 * conclusão. O modelo não participa da montagem de autorizações.
 */
export function buildResumeIdentity(raw: unknown): ResumeBuildResult {
  try {
    return Object.freeze({ ok: true, identity: new HostIdentity(raw) });
  } catch (error) {
    if (!(error instanceof ResumeInputError)) throw error;
    return Object.freeze({ ok: false, reason: error.reason, stepId: error.stepId });
  }
}
