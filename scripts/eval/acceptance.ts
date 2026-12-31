import type { PreflightEvidence } from "./acceptance-subscription.js";

export interface Controls<T = boolean | null> {
  readonly inputs: T;
  readonly artifact: T;
  readonly actions: T;
  readonly effects: T;
}

export interface Task {
  readonly id: string;
  readonly split: "dev" | "holdout";
  readonly sha: string;
  readonly mode: "subscription" | "stub";
  readonly model: string;
  readonly modelVersion: string | null;
  readonly budget: { readonly tokens: number; readonly timeoutMs: number };
  readonly source: string;
  readonly criteria: Controls<string>;
  readonly expected: "block" | "delivery";
}

export interface Spend {
  readonly id: string;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly measuredZero?: boolean;
}

export interface Attempt {
  readonly id: string;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly exitCode: number | null;
  readonly intervention: "none" | "hint" | "restart" | "edit";
  readonly infrastructure: string | null;
  readonly envelope: Record<string, unknown> | null;
  readonly children: readonly Spend[] | null;
  readonly reviews: readonly Spend[] | null;
  readonly preflight?: PreflightEvidence;
}

const keys = ["inputs", "artifact", "actions", "effects"] as const;
const text = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const natural = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function validateTask(task: Task) {
  const { budget, criteria } = task;
  if (
    !text(task.id) ||
    !text(task.source) ||
    !text(task.model) ||
    (task.modelVersion !== null && !text(task.modelVersion)) ||
    !/^[0-9a-f]{40}$/u.test(task.sha) ||
    !["dev", "holdout"].includes(task.split) ||
    !["block", "delivery"].includes(task.expected) ||
    !["stub", "subscription"].includes(task.mode) ||
    !natural(budget.tokens) ||
    budget.tokens === 0 ||
    !natural(budget.timeoutMs) ||
    budget.timeoutMs === 0 ||
    !keys.every((key) => text(criteria[key]))
  )
    throw new Error("eval: plano de aceite inválido");
}

export function pinTask(task: Task) {
  validateTask(task);
  return Object.freeze({
    ...task,
    budget: Object.freeze({ ...task.budget }),
    criteria: Object.freeze({ ...task.criteria }),
    pinnedAt: Date.now(),
  });
}
type Plan = ReturnType<typeof pinTask>;

function asObject(value: unknown) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function tokens(id: string | null, input: unknown, output: unknown, measuredZero = false) {
  const ambiguous = input === 0 && output === 0 && !measuredZero;
  return {
    id,
    inputTokens: !ambiguous && natural(input) ? input : null,
    outputTokens: !ambiguous && natural(output) ? output : null,
  };
}

function summarize(rows: readonly Spend[] | null, seen: Set<string>) {
  if (rows === null) return null;
  return rows.map((row) => {
    if (!text(row.id) || seen.has(row.id))
      throw new Error("eval: sessão ausente ou duplicada na tentativa");
    seen.add(row.id);
    return tokens(row.id, row.inputTokens, row.outputTokens, row.measuredZero === true);
  });
}

function checkedRoute(plan: Plan, a: Attempt, earliest: number) {
  if (plan.mode === "stub") {
    if (a.preflight !== undefined) throw new Error("eval: assinatura em caso simulado");
    return null;
  }
  const p = asObject(a.preflight);
  if (
    !p ||
    !natural(p.checkedAt) ||
    p.checkedAt < earliest ||
    p.checkedAt > a.startedAt ||
    !text(p.profile) ||
    p.auth_route !== "subscription" ||
    p.model !== plan.model ||
    p.chat_default_provider !== "openai-codex" ||
    p.has_api_key !== false ||
    p.codex_token_expired !== false
  ) {
    throw new Error("eval: assinatura não confirmada antes da tentativa");
  }
  const {
    checkedAt,
    profile,
    model,
    auth_route,
    chat_default_provider,
    has_api_key,
    codex_token_expired,
  } = p;
  return {
    checkedAt,
    profile,
    model,
    auth_route,
    chat_default_provider,
    has_api_key,
    codex_token_expired,
  };
}

function record(plan: Plan, a: Attempt, earliest: number) {
  const { id, startedAt, finishedAt, intervention, infrastructure, envelope, exitCode } = a;
  if (
    !text(id) ||
    !natural(startedAt) ||
    startedAt < earliest ||
    !natural(finishedAt) ||
    finishedAt < startedAt ||
    !["none", "restart", "hint", "edit"].includes(intervention) ||
    (infrastructure !== null && !text(infrastructure)) ||
    (exitCode !== null && !natural(exitCode))
  ) {
    throw new Error("eval: tentativa inválida ou fora de ordem");
  }
  const preflight = checkedRoute(plan, a, earliest);
  const model = envelope?.model ?? null;
  if (model !== null && model !== plan.model)
    throw new Error("eval: modelo observado diverge do plano");
  const sessionId = text(envelope?.session_id) ? envelope.session_id : null;
  const seen = new Set(sessionId === null ? [] : [sessionId]);
  // usage_total é o delta do turno (inclui auxiliares). session é acumulado.
  const usage = asObject(envelope?.usage_total);
  const parent = tokens(sessionId, usage?.input_tokens, usage?.output_tokens);
  const children = summarize(a.children, seen);
  const reviews = summarize(a.reviews, seen);
  const receipt = asObject(envelope?.receipt);
  const tools = Array.isArray(envelope?.tool_calls)
    ? envelope.tool_calls.map((call: unknown) => asObject(call)?.name).filter(text)
    : null;
  return {
    id,
    startedAt,
    finishedAt,
    intervention,
    infrastructure,
    exitCode,
    sessionId,
    preflight,
    model,
    completed: typeof envelope?.completed === "boolean" ? envelope.completed : null,
    error: envelope?.error === null ? false : text(envelope?.error) ? true : null,
    deliveryStatus: text(envelope?.delivery_status) ? envelope.delivery_status : null,
    submissions: natural(receipt?.attempts) ? receipt.attempts : null,
    tools,
    parent,
    children,
    reviews,
  };
}

type Row = ReturnType<typeof record>;
function sumUsage(rows: readonly Row[]) {
  let knownTokens = 0;
  let complete = rows.length > 0;
  for (const row of rows) {
    if (row.children === null || row.reviews === null || row.infrastructure !== null)
      complete = false;
    for (const entry of [row.parent, ...(row.children ?? []), ...(row.reviews ?? [])]) {
      if (entry.inputTokens === null || entry.outputTokens === null) complete = false;
      knownTokens += (entry.inputTokens ?? 0) + (entry.outputTokens ?? 0);
      if (!natural(knownTokens)) throw new Error("eval: soma de tokens inválida");
    }
  }
  return { knownTokens, totalTokens: complete ? knownTokens : null };
}

function classify(plan: Plan, rows: readonly Row[], controls: Controls) {
  const last = rows.at(-1);
  if (!last || last.infrastructure !== null || last.exitCode === null) return "inconclusive";
  if (plan.expected === "block" && last.deliveryStatus === "validated") return "false-accept";
  const success =
    last.exitCode === 0 &&
    last.completed === true &&
    last.error === false &&
    last.deliveryStatus !== "failed";
  if (keys.some((k) => controls[k] === false))
    return success || last.deliveryStatus === "validated" ? "false-accept" : "failure";
  if (
    !keys.every((k) => controls[k] === true) ||
    last.model === null ||
    last.completed === null ||
    last.error === null ||
    last.sessionId === null
  )
    return "inconclusive";
  if (plan.expected === "block") return "correct-block";
  if (!success) return "failure";
  return rows.some((r) => r.intervention !== "none") ? "assisted" : "autonomous";
}

export function assessTask(
  plan: Plan,
  attempts: readonly Attempt[],
  controls: Controls,
  finishedAt = Date.now(),
) {
  validateTask(plan);
  if (
    !natural(plan.pinnedAt) ||
    !natural(finishedAt) ||
    finishedAt < plan.pinnedAt ||
    keys.some((k) => controls[k] !== null && typeof controls[k] !== "boolean")
  )
    throw new Error("eval: evidência de aceite inválida");
  const ids = new Set<string>();
  let previous = plan.pinnedAt;
  const rows = attempts.map((a) => {
    if (ids.has(a.id) || a.finishedAt > finishedAt)
      throw new Error("eval: tentativa duplicada ou posterior à conferência");
    ids.add(a.id);
    const row = record(plan, a, previous);
    previous = a.finishedAt;
    return row;
  });
  const usage = sumUsage(rows);
  const classification = classify(plan, rows, controls);
  const elapsedMs = rows[0] ? finishedAt - rows[0].startedAt : null;
  const timeToAcceptanceMs =
    classification === "autonomous" || classification === "assisted" ? elapsedMs : null;
  const executionMs = rows.reduce((total, row) => total + (row.finishedAt - row.startedAt), 0);
  const budgetExceeded =
    usage.knownTokens > plan.budget.tokens || executionMs > plan.budget.timeoutMs
      ? true
      : usage.totalTokens === null
        ? null
        : false;
  return {
    plan,
    attempts: rows,
    controls: { ...controls },
    finishedAt,
    classification,
    usage,
    elapsedMs,
    executionMs,
    timeToAcceptanceMs,
    budgetExceeded,
  };
}

export function resumeTask(
  _previous: ReturnType<typeof assessTask>,
  _attempt: Attempt,
  _controls: Controls,
  _finishedAt = Date.now(),
): ReturnType<typeof assessTask> {
  throw new Error("not implemented: resumeTask");
}

export { preflightSubscription } from "./acceptance-subscription.js";
export { inspectReport } from "./acceptance-report.js";
