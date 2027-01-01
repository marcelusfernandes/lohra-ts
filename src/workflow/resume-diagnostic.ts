import type { DurableRunView } from "./durable-view.js";
import {
  compareResumeIdentities,
  type ResumeApproval,
  type ResumeComparison,
} from "./resume-comparison.js";
import { identityForSpec } from "./resume-diagnostic-plan.js";
import { MAX_RESUME_STEPS, type ResumeIdentity } from "./resume-identity.js";
import { digest, ResumeInputError } from "./resume-identity-json.js";
import { authorizeWorkflowPlan, resumeOrigin, type ResumeHostScope } from "./resume-host.js";
import { resumeRecordFromPayload } from "./resume-record.js";
import {
  MAX_ROUTE_PIVOTS_PER_RUN,
  pivotResume,
  type RouteChannel,
  type RouteOverride,
} from "./route-override.js";
import type { TierMap } from "./tiers.js";
import type { JsonRecord, WorkflowSpec } from "./types.js";

export { buildWorkflowIdentity } from "./resume-diagnostic-plan.js";

type Status = ResumeComparison["status"] | "refused";

interface RouteDiagnostic {
  readonly channel: RouteChannel | "base" | "refused";
  readonly reason: "explicit" | "suggested" | "pivot_limit" | "unchanged";
  readonly pivots_used: number;
  /** Somente o pivô. Não concede acesso a ferramentas ou permissão de despacho. */
  readonly authorized: boolean | null;
}

interface StepDiagnostic {
  readonly node_id: string;
  readonly node_index: number | null;
  readonly status: Status;
  readonly reason: string | null;
  readonly recheck: boolean;
}

export interface ResumeDiagnostic {
  readonly route: RouteDiagnostic;
  readonly status: Status;
  readonly reason: string | null;
  readonly steps: readonly StepDiagnostic[];
}

interface DiagnosticInput {
  readonly row: JsonRecord;
  readonly view: DurableRunView;
  readonly spec: WorkflowSpec;
  readonly order: WorkflowSpec["nodes"];
  readonly tiers: TierMap;
  readonly route?: RouteOverride;
  readonly authorizationJson?: string;
  readonly host?: ResumeHostScope;
  readonly hostForRun?: (runId: string) => ResumeHostScope | null;
}

/** A autorização é da transição feita pelo host agora. Vincular diretamente
 * a origem à decisão antiga permitiria encobrir uma troca de rota anterior. */
function routeApprovals(base: ResumeIdentity, next: ResumeIdentity, channel: RouteChannel) {
  const approvals: ResumeApproval[] = [];
  for (const [i, step] of base.steps.entries()) {
    const target = next.steps[i];
    if (!target || step.stepId !== target.stepId || step.route === target.route) continue;
    approvals.push({
      runId: base.runId,
      stepId: step.stepId,
      field: "route",
      source: channel,
      from: step.route,
      to: target.route,
    });
  }
  return approvals;
}

function comparePlan(
  prior: ResumeIdentity,
  base: ResumeIdentity,
  next: ResumeIdentity,
  channel: RouteChannel | undefined,
  route: RouteDiagnostic,
  positions: ReadonlyMap<string, number>,
): ResumeDiagnostic {
  const grants = channel ? routeApprovals(base, next, channel) : [];
  const comparison = compareResumeIdentities(prior, next, grants);
  // Um pivô que volta à origem também não saneia uma alteração intermediária.
  const initial = channel ? compareResumeIdentities(prior, base) : comparison;
  const changes =
    initial === comparison ? comparison.changes : [...initial.changes, ...comparison.changes];
  const affected = new Set([...initial.affected, ...comparison.affected]);
  const ids = new Set([...next.steps, ...prior.steps].map((step) => step.stepId));
  const steps = Array.from(ids, (node_id): StepDiagnostic => {
    const local = changes.filter((c) => c.stepId === null || c.stepId === node_id);
    const differences = local.filter((c) => c.source === null);
    const change =
      differences.find((c) => c.field === "destination") ??
      differences.find((c) => c.field === "permissions") ??
      differences[0] ??
      local[0];
    const recheck = affected.has(node_id);
    return {
      node_id,
      node_index: positions.get(node_id) ?? null,
      status: !change ? "equivalent" : change.source === null ? "diverged" : "adapted",
      reason: change?.field ?? (recheck ? "dependency" : null),
      recheck,
    };
  });
  const status = initial.status === "diverged" ? "diverged" : comparison.status;
  const relevant = steps.filter((step) => step.status === status && step.recheck);
  const reason =
    relevant.find((step) => step.reason === "destination")?.reason ??
    relevant.find((step) => step.reason === "permissions")?.reason ??
    relevant[0]?.reason ??
    comparison.reason;
  return { route, status, reason: status === "equivalent" ? null : reason, steps };
}

/** Plano de retomada sobre um único retrato. Nenhuma consulta ao cache, ao
 * monitor ou a um executor. As etapas seguem a ordem da especificação. */
export function diagnoseResume(input: DiagnosticInput): ResumeDiagnostic {
  const { row, view, spec, tiers, authorizationJson } = input;
  const routed = pivotResume(
    spec,
    {
      tiers,
      resumeRunId: view.run_id,
      ...(input.route === undefined ? {} : { routeOverride: input.route }),
    },
    { pivots: view.pivots, pauseReason: view.pause_reason, checkpoint: view.checkpoint },
  );
  const pivots_used = view.pivots.length;
  const channel = routed.ok ? routed.override?.channel : undefined;
  const route: RouteDiagnostic = {
    channel: routed.ok ? (channel ?? "base") : "refused",
    reason:
      channel === "operator"
        ? "explicit"
        : channel === "route_envelope"
          ? "suggested"
          : pivots_used >= MAX_ROUTE_PIVOTS_PER_RUN
            ? "pivot_limit"
            : "unchanged",
    pivots_used,
    authorized: !routed.ok ? false : channel ? true : null,
  };
  const positions = new Map(input.order.map((node, i) => [digest("stepId", node.id), i]));
  function unavailable(
    reason: string,
    status: "insufficient" | "refused" = "insufficient",
  ): ResumeDiagnostic {
    return {
      route,
      status,
      reason,
      steps: spec.nodes.slice(0, MAX_RESUME_STEPS).map((node) => {
        const node_id = digest("stepId", node.id);
        return {
          node_id,
          node_index: positions.get(node_id) ?? null,
          status,
          reason,
          recheck: true,
        };
      }),
    };
  }
  if (!routed.ok) return unavailable("pivot_limit", "refused");
  if (spec.nodes.length > MAX_RESUME_STEPS) return unavailable("limit");
  const record = resumeRecordFromPayload(view.run_id, row.pause_payload_json);
  if (record.status !== "ok")
    return unavailable(record.status === "refused" ? record.reason : record.status);
  if (record.pending) return unavailable("pending");
  if (!record.confirmed) return unavailable("absent");
  let host: ResumeHostScope | undefined;
  try {
    host = input.host ?? input.hostForRun?.(view.run_id) ?? undefined;
  } catch {
    return unavailable("missing_authorization");
  }
  if (
    host === undefined &&
    (authorizationJson === undefined || record.confirmed.identity.origin !== undefined)
  )
    return unavailable("missing_authorization");
  if (host !== undefined && record.confirmed.identity.origin !== resumeOrigin(host))
    return unavailable("unverified_origin");
  // Uma célula não comprova entrega. A projeção de nós também não resolve
  // o material de templates que só seriam carregados durante a execução.
  if (record.confirmed.identity.steps.some((step) => step.evidence !== null))
    return unavailable("missing_evidence");
  if (spec.nodes.some((node) => node.type === "workflow")) return unavailable("nested_workflow");
  try {
    const context =
      host === undefined
        ? { row, tiers, authorizationJson: authorizationJson as string }
        : authorizeWorkflowPlan({ row, tiers, host }, spec);
    const base = identityForSpec(context, spec);
    if (!base.ok) return unavailable(base.reason);
    const next = routed.spec === spec ? base : identityForSpec(context, routed.spec);
    if (!next.ok) return unavailable(next.reason);
    const decision = comparePlan(
      record.confirmed.identity,
      base.identity,
      next.identity,
      channel,
      route,
      positions,
    );
    if (decision.status !== "diverged" && "deliveryBound" in context && !context.deliveryBound)
      return unavailable("invalid_completion");
    return decision;
  } catch (error) {
    if (!(error instanceof ResumeInputError)) throw error;
    return unavailable(error.reason);
  }
}
