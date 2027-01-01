import { stringifyJsonPreservingNumbers } from "../serialization/json-numbers.js";
import { resolveLeafRequestOptions } from "./engine-leaf-request.js";
import { routingOf } from "./engine-utils.js";
import { dependencies } from "./graph.js";
import { mergeBodyIntoNode } from "./leaf-options.js";
import { loadsOr } from "./jsonio.js";
import { ANSWER_NODE_TYPES } from "./nodes.js";
import { pathRef } from "./predicates.js";
import {
  buildResumeIdentity,
  MAX_RESUME_STEPS,
  type ResumeBuildResult,
} from "./resume-identity.js";
import { digest, isRecord, readDecision, ResumeInputError } from "./resume-identity-json.js";
import { validateSpec } from "./schema.js";
import type { TierMap } from "./tiers.js";
import { isValidationError, Node, type JsonRecord, type WorkflowSpec } from "./types.js";

interface WorkflowPlanInput {
  readonly row: JsonRecord;
  readonly tiers: TierMap;
}

export interface WorkflowIdentityInput extends WorkflowPlanInput {
  /** JSON interno do host. O argumento da ferramenta não fornece essa autorização. */
  readonly authorizationJson: string;
}

export interface AuthorizedWorkflowPlan extends WorkflowPlanInput {
  readonly origin: string;
  readonly grants: ReadonlyMap<string, JsonRecord>;
}

function invalid(): never {
  throw new ResumeInputError("invalid_decision");
}

function keys(value: JsonRecord, fields: readonly string[]): boolean {
  return (
    Object.keys(value).length === fields.length && fields.every((key) => Object.hasOwn(value, key))
  );
}

// A tentativa do contexto causal da folha começa em zero. A tentativa da
// aquisição do workflow não identifica uma folha e nunca é usada como padrão.
function grantsByStep(raw: string, runId: string, size: number) {
  const input = readDecision(raw);
  if (
    !isRecord(input) ||
    !keys(input, ["runId", "steps"]) ||
    input.runId !== runId ||
    !Array.isArray(input.steps) ||
    input.steps.length !== size
  )
    invalid();
  const grants = new Map<string, JsonRecord>();
  for (const grant of input.steps as unknown[]) {
    if (
      !isRecord(grant) ||
      !keys(grant, ["stepId", "childId", "attempt", "obligation", "destination", "permissions"])
    )
      invalid();
    const { stepId, attempt, permissions } = grant;
    if (
      typeof stepId !== "string" ||
      grants.has(stepId) ||
      typeof attempt !== "number" ||
      !Number.isSafeInteger(attempt) ||
      attempt < 0 ||
      !Number.isSafeInteger(attempt + 1) ||
      !(Array.isArray(permissions) || isRecord(permissions))
    )
      invalid();
    grants.set(stepId, { ...grant, attempt: attempt + 1 });
  }
  return grants;
}

// resolveValue preserva o tipo só para uma referência integral, com espaços
// externos opcionais. Interpolar uma lista no meio de texto produz texto.
function mayHaveItems(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return typeof value === "string" && pathRef(value.trim()) !== null;
}

// Uma exceção de conversão impede o despacho. O efeito de NaN depende
// da operação que usa o contador.
function numericCount(value: unknown): number {
  try {
    return Number(value ?? 1);
  } catch (error) {
    if (error instanceof TypeError) invalid();
    throw error;
  }
}

// runLoop e runVerify elevam contadores pequenos a 1, mas não iteram com NaN.
function canIterate(value: unknown): boolean {
  return !Number.isNaN(numericCount(value));
}

// Descartar somente impedimentos literais. As referências ainda dependem da
// execução, mesmo se a simulação não tiver chegado a despachar uma folha.
function canSpawnModel({ type, fields }: Node): boolean {
  if (type === "call" || ANSWER_NODE_TYPES.has(type) || type === "workflow") return false;
  if (type === "agent") return fields.prompt !== null;
  if (type === "parallel") return mayHaveItems(fields.branches);
  if (type === "judge_panel") return mayHaveItems(fields.attempts);
  if (type === "verify") return fields.finding !== null && canIterate(fields.skeptics);
  if (type === "completeness_check") return fields.task !== null && fields.results !== null;
  if (type === "loop_until_dry") {
    if (!isRecord(fields.body)) return false;
    // runLoop converte ambos os contadores antes de resolver o primeiro prompt.
    const stopAfter = canIterate(fields.stop_after_k_empty);
    const rounds = canIterate(fields.max_rounds);
    return fields.body.prompt !== null && rounds && stopAfter;
  }
  if (type === "switch" && isRecord(fields.cases))
    return Object.values(fields.cases).some((body) => body !== null);
  return true;
}

// runPipeline resolve items, mas só percorre a lista declarada de estágios.
// Um prompt nulo interrompe todos os itens naquele estágio, preservando as
// rotas dos anteriores. O contêiner nunca tem uma rota própria.
function modelOperations(node: Node): readonly Node[] {
  if (node.type !== "pipeline") return canSpawnModel(node) ? [node] : [];
  const { items, stages, model, provider, effort, tier, tool_less } = node.fields;
  if (!mayHaveItems(items) || !Array.isArray(stages)) return [];
  const operations: Node[] = [];
  for (const stage of stages as unknown[]) {
    if (!isRecord(stage)) invalid();
    if (stage.prompt === null) break;
    // Only the inherited leaf fields consumed here are needed. Copying the
    // whole pipeline into every stage would also copy its list of stages.
    operations.push(
      new Node(node.id, node.type, { model, provider, effort, tier, tool_less, ...stage }),
    );
  }
  return operations;
}

/** Capability of any leaf this node could reach. The declared execution shape
 * is independent of cache hits, remaining budget, and what a model returns. */
export function canUseWorkflowTools(node: Node, tiers: TierMap, schemas: JsonRecord): boolean {
  const operations = modelOperations(node);
  if (operations.length === 0) return false;
  const { fields, type } = node;
  const canUse = (leaf: Node, role: string, itemIndex?: number): boolean =>
    resolveLeafRequestOptions(
      leaf,
      tiers,
      null,
      itemIndex === undefined ? { role } : { role, itemIndex },
      schemas,
    ).spawn.toolLess !== true;
  const bodyCanUse = (body: unknown, role: string): boolean =>
    isRecord(body) && body.prompt !== null && canUse(mergeBodyIntoNode(node, body), role);

  switch (type) {
    case "pipeline":
      return operations.some((stage) => canUse(stage, "pipeline.stage"));
    case "loop":
    case "loop_until_dry":
      return bodyCanUse(fields.body, "loop.round");
    case "switch":
      return (
        isRecord(fields.cases) &&
        Object.values(fields.cases).some((body) => bodyCanUse(body, "switch.case"))
      );
    case "parallel": {
      const branches = fields.branches;
      return Array.isArray(branches)
        ? branches.some((_, index) => canUse(node, "parallel.branch", index))
        : canUse(node, "parallel.branch");
    }
    case "gate":
      // A successful draft can reach a reviewer with the outer node's tools.
      return canUse(node, "gate.reviewer") || bodyCanUse(fields.body, "gate.body");
    case "judge_panel":
      // Attempts already use the outer node's tools before synthesis.
      return canUse(node, "judge.attempt");
    default:
      return canUse(node, type);
  }
}

// Somente provider/model são substituíveis por um pivô. O esforço, inclusive
// quando vem do tier, continua nos parâmetros da operação.
function routing(node: Node, tiers: TierMap) {
  const stages = modelOperations(node);
  const resolved = stages.map((stage) => routingOf(stage, tiers));
  const pinned = stages.some(
    (stage, index) =>
      Object.keys(resolved[index] ?? {}).length > 0 || typeof stage.fields.tier === "string",
  );
  return {
    // Uma única identidade por nó, inclusive se só um estágio declara rota.
    route: pinned
      ? {
          provider: digest(
            "workflow_providers",
            resolved.map((r) => r.provider ?? null),
          ),
          model: digest(
            "workflow_models",
            resolved.map((r) => r.model ?? null),
          ),
        }
      : null,
    effort: resolved.map((r) => r.effort ?? null),
  };
}

function without(fields: JsonRecord, keys: readonly string[]) {
  return Object.fromEntries(Object.entries(fields).filter(([name]) => !keys.includes(name)));
}

function parameters(fields: JsonRecord, pipeline: boolean): JsonRecord {
  const rest = without(fields, ["provider", "model"]);
  if (!pipeline || !Array.isArray(rest.stages)) return rest;
  return {
    ...rest,
    stages: (rest.stages as unknown[]).map((stage) => {
      if (!isRecord(stage)) invalid();
      return parameters(stage, false);
    }),
  };
}

/** Monta a identidade de uma especificação validada a partir do JSON original
 * da linha. A versão roteada só fornece a resolução de rotas. Nunca remontar
 * os parâmetros a partir da visão tolerante do serviço ou das células. */
export function identityForSpec(
  input: WorkflowIdentityInput | AuthorizedWorkflowPlan,
  spec: WorkflowSpec,
): ResumeBuildResult {
  const { row, tiers } = input;
  try {
    if (spec.nodes.length > MAX_RESUME_STEPS) throw new ResumeInputError("limit");
    const runId = row.run_id;
    const raw = readDecision(row.spec_json);
    const args = readDecision(row.args_json);
    if (
      !isRecord(raw) ||
      !isRecord(args) ||
      typeof runId !== "string" ||
      !Array.isArray(raw.nodes) ||
      raw.nodes.length !== spec.nodes.length
    )
      invalid();
    if (row.tainted !== 1 && row.tainted !== 0 && row.tainted !== 1n && row.tainted !== 0n)
      invalid();
    const { nodes, ...header } = raw;
    const grants =
      "grants" in input
        ? input.grants
        : grantsByStep(input.authorizationJson, runId, spec.nodes.length);
    const ids = new Set(spec.nodes.map((n) => n.id));
    const scope = digest("workflow_inputs", {
      header,
      args,
      ...("origin" in input
        ? { template: [row.template_ref ?? null, row.template_hash ?? null] }
        : {}),
    });
    const steps = spec.nodes.map((node, i) => {
      const grant = grants.get(node.id);
      const original: unknown = nodes[i];
      if (!grant || !isRecord(original) || original.id !== node.id || original.type !== node.type)
        invalid();
      const { type, tool = null } = original;
      const fields = without(original, ["id", "type", "tool", "depends_on"]);
      // runJudgePanel converte judges após reconhecer uma lista, mesmo vazia.
      // Use só o literal do JSON lido acima. NaN ainda permite as tentativas.
      if (
        type === "judge_panel" &&
        (Array.isArray(fields.attempts) || mayHaveItems(fields.attempts))
      )
        numericCount(fields.judges);
      const { route, effort } = routing(node, tiers);
      return {
        ...grant,
        permissions: { policy: grant.permissions, tainted: Number(row.tainted) === 1 },
        operation: type,
        tool,
        parameters: { scope, fields: parameters(fields, node.type === "pipeline"), effort },
        dependsOn: [...dependencies(node, ids)],
        route,
      };
    });
    return buildResumeIdentity(
      stringifyJsonPreservingNumbers({
        version: 1,
        runId,
        ...("origin" in input ? { origin: input.origin } : {}),
        steps,
        completions: [],
      }),
    );
  } catch (error) {
    if (!(error instanceof ResumeInputError)) throw error;
    return { ok: false, reason: error.reason, stepId: error.stepId };
  }
}

/** Identidade da rota gravada, sem aplicar sugestão ou consumir pivôs. */
export function buildWorkflowIdentity(input: WorkflowIdentityInput): ResumeBuildResult {
  const spec = validateSpec(loadsOr(input.row.spec_json, null));
  if (isValidationError(spec)) return { ok: false, reason: "invalid_decision", stepId: null };
  return identityForSpec(input, spec);
}
