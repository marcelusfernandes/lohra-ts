import { isProxy } from "node:util/types";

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
  readonly origin?: string;
  readonly steps: readonly ResumeStep[];
}

export type ResumeBuildResult =
  | { readonly ok: true; readonly identity: ResumeIdentity }
  | { readonly ok: false; readonly reason: ResumeFault; readonly stepId: string | null };

const COMMON_KEYS = [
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
  const row = record(value, [...COMMON_KEYS, "route"]);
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

function decisionWithOrigin(value: unknown, keys: readonly string[]) {
  return record(
    value,
    isRecord(value) && Object.hasOwn(value, "origin") ? [...keys, "origin"] : keys,
  );
}

function plan(raw: unknown): Omit<ResumeIdentity, "version"> {
  const input = decisionWithOrigin(readDecision(raw), ["version", "runId", "steps", "completions"]);
  if (input.version !== 1) throw new ResumeInputError("version");
  const runId = identifier("runId", input.runId);
  const steps = list(input.steps).map(plannedStep);
  if (steps.length === 0) throw new ResumeInputError("invalid_decision");
  const results = completions(runId, validateGraph(steps), list(input.completions));
  return {
    runId,
    ...originOf(input),
    steps: steps.map((step) => ({ ...step, evidence: results.get(step.stepId) ?? null })),
  };
}

function fingerprint(value: unknown): string {
  if (typeof value !== "string" || value.length !== 64 || !/^[a-f0-9]+$/u.test(value))
    throw new ResumeInputError("invalid_decision");
  return value;
}

function storedStep(value: unknown): ResumeStep {
  const row = record(value, [...COMMON_KEYS, "routeDigest", "evidenceDigest"]);
  const { attempt, routeDigest, evidenceDigest } = row;
  const dependsOn = list(row.dependsOn).map(fingerprint);
  if (
    typeof attempt !== "number" ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1 ||
    dependsOn.some((id, i) => i > 0 && id <= (dependsOn[i - 1] ?? ""))
  )
    throw new ResumeInputError("invalid_decision");
  return {
    stepId: fingerprint(row.stepId),
    childId: fingerprint(row.childId),
    attempt,
    obligation: fingerprint(row.obligation),
    operation: fingerprint(row.operation),
    tool: fingerprint(row.tool),
    parameters: fingerprint(row.parameters),
    destination: fingerprint(row.destination),
    permissions: fingerprint(row.permissions),
    dependsOn: Object.freeze(dependsOn),
    route: routeDigest === null ? null : fingerprint(routeDigest),
    evidence: evidenceDigest === null ? null : fingerprint(evidenceDigest),
  };
}

const fromStorage = Symbol("resume-storage");

function originOf(input: Readonly<Record<string, unknown>>) {
  return Object.hasOwn(input, "origin") ? { origin: fingerprint(input.origin) } : {};
}

function storedPlan(raw: unknown): Omit<ResumeIdentity, "version"> {
  const input = decisionWithOrigin(raw, ["version", "runId", "steps"]);
  if (input.version !== 1) throw new ResumeInputError("version");
  const runId = fingerprint(input.runId);
  const steps = list(input.steps).map(storedStep);
  if (steps.length === 0) throw new ResumeInputError("invalid_decision");
  const nodes = validateGraph(steps);
  for (const step of steps) {
    if (step.evidence !== null && step.dependsOn.some((id) => nodes.get(id)?.evidence === null))
      throw new ResumeInputError("invalid_completion");
  }
  return { runId, ...originOf(input), steps };
}

// O vínculo de uma autorização inclui escopo e tentativa. Comparamos os digests
// de conteúdo em separado para não inventar uma troca de rota ao trocar o filho.
class HostIdentity implements ResumeIdentity {
  readonly version = 1;
  readonly runId: string;
  readonly origin?: string;
  readonly steps: readonly ResumeStep[];
  readonly #materials = new Map<string, Pick<ResumeStep, "route" | "evidence">>();

  constructor(raw: unknown, source?: typeof fromStorage) {
    const { runId, origin, steps } = source === fromStorage ? storedPlan(raw) : plan(raw);
    this.runId = runId;
    if (origin !== undefined) this.origin = origin;
    this.steps = Object.freeze(
      steps.map((step) => {
        const { evidence } = step;
        this.#materials.set(step.stepId, { route: step.route, evidence });
        const scope = [
          this.runId,
          ...(origin === undefined ? [] : [origin]),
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

  static snapshot(value: ResumeIdentity) {
    if (!HostIdentity.valid(value)) throw new ResumeInputError("invalid_decision");
    const steps = value.steps.map(({ route: _route, evidence: _evidence, ...step }) => {
      const material = value.#materials.get(step.stepId);
      if (!material) throw new ResumeInputError("invalid_decision");
      return { ...step, routeDigest: material.route, evidenceDigest: material.evidence };
    });
    return {
      version: value.version,
      runId: value.runId,
      ...(value.origin === undefined ? {} : { origin: value.origin }),
      steps,
    };
  }

  static valid(value: unknown): value is HostIdentity {
    return value !== null && typeof value === "object" && #materials in value;
  }

  sameMaterial(other: HostIdentity, stepId: string, field: "route" | "evidence"): boolean {
    return this.#materials.get(stepId)?.[field] === other.#materials.get(stepId)?.[field];
  }
}

Object.freeze(HostIdentity);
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

export interface ResumeEntry {
  readonly attempt: number;
  readonly identity: ResumeIdentity;
  readonly reason: null | "operator" | "route_envelope" | "new_evidence";
}

export interface ResumeDecisions {
  readonly confirmed: ResumeEntry | null;
  readonly pending: ResumeEntry | null;
}

function encodeEntry(entry: ResumeEntry | null) {
  return entry === null
    ? null
    : {
        attempt: entry.attempt,
        reason: entry.reason,
        identity: HostIdentity.snapshot(entry.identity),
      };
}

export function encodeDecisions(decisions: ResumeDecisions) {
  const body = {
    version: 1,
    confirmed: encodeEntry(decisions.confirmed),
    pending: encodeEntry(decisions.pending),
  };
  return { ...body, checksum: digest("resume_record", body) };
}

export function validatedEntry(runId: string, entry: unknown): ResumeEntry {
  if (
    isProxy(entry) ||
    !isRecord(entry) ||
    !["attempt", "identity", "reason"].every(
      (key) => Object.getOwnPropertyDescriptor(entry, key)?.value !== undefined,
    )
  )
    throw new ResumeInputError("invalid_decision");
  const { attempt, identity, reason } = entry;
  if (
    !HostIdentity.valid(identity) ||
    identity.runId !== identifier("runId", runId) ||
    typeof attempt !== "number" ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1 ||
    !(
      reason === null ||
      reason === "operator" ||
      reason === "route_envelope" ||
      reason === "new_evidence"
    )
  )
    throw new ResumeInputError("invalid_decision");
  return Object.freeze({ attempt, identity, reason });
}

// Não exportar o construtor de identidades a partir de resumos. O caminho de
// volta só aceita as duas posições de um registro íntegro do run esperado.
export function decodeDecisions(runId: string, value: unknown): ResumeDecisions {
  if (isRecord(value) && typeof value.version === "number" && value.version !== 1)
    throw new ResumeInputError("version");
  const { version, confirmed, pending, checksum } = record(value, [
    "version",
    "confirmed",
    "pending",
    "checksum",
  ]);
  if (
    version !== 1 ||
    fingerprint(checksum) !== digest("resume_record", { version, confirmed, pending })
  )
    throw new ResumeInputError("invalid_decision");
  function decode(entry: unknown): ResumeEntry | null {
    if (entry === null) return null;
    const row = record(entry, ["attempt", "reason", "identity"]);
    const identity = new HostIdentity(row.identity, fromStorage);
    return validatedEntry(runId, {
      attempt: row.attempt,
      reason: row.reason,
      identity,
    });
  }
  const base = decode(confirmed);
  const next = decode(pending);
  if ((!base && !next) || (base && next && next.attempt <= base.attempt))
    throw new ResumeInputError("invalid_decision");
  return Object.freeze({ confirmed: base, pending: next });
}
