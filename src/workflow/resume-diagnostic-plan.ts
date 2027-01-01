import { stringifyJsonPreservingNumbers } from "../serialization/json-numbers.js";
import { routingOf } from "./engine-utils.js";
import { dependencies } from "./graph.js";
import { loadsOr } from "./jsonio.js";
import { ANSWER_NODE_TYPES } from "./nodes.js";
import {
  buildResumeIdentity,
  MAX_RESUME_STEPS,
  type ResumeBuildResult,
} from "./resume-identity.js";
import { digest, isRecord, readDecision, ResumeInputError } from "./resume-identity-json.js";
import { validateSpec } from "./schema.js";
import type { TierMap } from "./tiers.js";
import { isValidationError, Node, type JsonRecord, type WorkflowSpec } from "./types.js";

export interface WorkflowIdentityInput {
  readonly row: JsonRecord;
  readonly tiers: TierMap;
  /** JSON interno do host. O argumento da ferramenta não fornece essa autorização. */
  readonly authorizationJson: string;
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

// O tier padrão só se aplica a uma folha que pode receber uma requisição de
// modelo. O cache de um grupo vazio pode incluir rota sem que exista uma
// operação de modelo.
function canSpawnModel({ type, fields }: Node): boolean {
  if (type === "call" || ANSWER_NODE_TYPES.has(type) || type === "workflow") return false;
  const empty = (items: unknown) => Array.isArray(items) && items.length === 0;
  if (type === "parallel") return !empty(fields.branches);
  // runPipeline resolve referências em items, mas só percorre stages quando
  // o próprio campo é uma lista. Sem estágios, o contêiner não usa o tier.
  if (type === "pipeline")
    return !empty(fields.items) && Array.isArray(fields.stages) && fields.stages.length > 0;
  if (type === "judge_panel") return !empty(fields.attempts);
  if (type === "switch" && isRecord(fields.cases))
    return Object.values(fields.cases).some((body) => body !== null);
  return true;
}

// Somente provider/model são substituíveis por um pivô. O esforço, inclusive
// quando vem do tier, continua nos parâmetros da operação. Uma etapa de
// pipeline herda os campos do nó antes de resolver sua rota, como em runPipeline.
function routing(node: Node, tiers: TierMap) {
  if (!canSpawnModel(node)) return { route: null, effort: [] };
  const stages =
    node.type === "pipeline" && Array.isArray(node.fields.stages)
      ? (node.fields.stages as unknown[]).map((stage) => {
          if (!isRecord(stage)) invalid();
          const { model, provider, effort, tier } = node.fields;
          return new Node(node.id, node.type, { model, provider, effort, tier, ...stage });
        })
      : [node];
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
  { row, tiers, authorizationJson }: WorkflowIdentityInput,
  spec: WorkflowSpec,
): ResumeBuildResult {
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
    const grants = grantsByStep(authorizationJson, runId, spec.nodes.length);
    const ids = new Set(spec.nodes.map((n) => n.id));
    const scope = digest("workflow_inputs", { header, args });
    const steps = spec.nodes.map((node, i) => {
      const grant = grants.get(node.id);
      const original: unknown = nodes[i];
      if (!grant || !isRecord(original) || original.id !== node.id || original.type !== node.type)
        invalid();
      const { type, tool = null } = original;
      const fields = without(original, ["id", "type", "tool", "depends_on"]);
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
      stringifyJsonPreservingNumbers({ version: 1, runId, steps, completions: [] }),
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
