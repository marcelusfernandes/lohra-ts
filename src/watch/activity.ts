import { randomUUID } from "node:crypto";
import { isProxy } from "node:util/types";

export const ACTIVITY_EVENT_BYTES = 1024;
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

/**
 * O host cria uma referência por entidade e a reutiliza enquanto ela vive.
 * O monitor nunca precisa conhecer o ID real, nem manter um mapa de correlação.
 * A marca privada impede a injeção de identificadores pelo JSON do modelo.
 */
export class ActivityId<K extends Scope> {
  readonly #value = randomUUID();

  public constructor(public readonly kind: K) {
    Object.freeze(this);
  }

  public static read(value: unknown, kind: Scope): string | undefined {
    if (typeof value !== "object" || value === null || !(#value in value) || value.kind !== kind)
      return undefined;
    return value.#value;
  }
}

const CALL_PHASES = [
  "started",
  "waiting",
  "completed",
  "cancel_requested",
  "cancelled",
  "failed",
] as const;
const TASK_PHASES = [
  ...CALL_PHASES,
  "assigned",
  "queued",
  "admitted",
  "steered",
  "paused",
  "resumed",
] as const;
const TOOL_PHASES = [...CALL_PHASES, "evaluating", "admitted", "refused", "returned"] as const;
const WAITS = ["child", "provider", "permission"] as const;
// Um código escolhido pelo host após identificar a origem da ferramenta.
// Nunca use o nome vindo do MCP como rótulo, mesmo se ele coincidir com um destes.
const TOOLS = [
  "terminal",
  "read_file",
  "write_file",
  "web_search",
  "delegate_task",
  "spawn_session",
  "run_workflow",
  "builtin",
  "mcp",
  "unknown",
] as const;

// A mesma estrutura nas duas margens. Só a saída leva strings no lugar de referências.
type Id<Public extends boolean, K extends Scope> = Public extends true ? string : ActivityId<K>;
type Stamp<P extends boolean> = {
  origin: Id<P, "origin">;
  seq: number;
  occurredAtMs: number;
};
type Context<P extends boolean> = {
  profile: Id<P, "profile">;
  session: Id<P, "session">;
  turn: Id<P, "turn">;
  task: Id<P, "task">;
  attemptId: Id<P, "attempt">;
  attempt?: number;
} & (
  | { relation: "root"; agent: Id<P, "agent"> }
  | { relation: "direct"; agent: Id<P, "agent">; parent: Id<P, "agent"> }
  | {
      relation: "workflow";
      agent: Id<P, "agent"> | null;
      parent?: Id<P, "agent">;
      run: Id<P, "run">;
      segment?: Id<P, "segment">;
      step?: Id<P, "step">;
    }
);
type Fact<P extends boolean> = { waitingFor?: (typeof WAITS)[number] } & (
  | { subject: "task"; phase: (typeof TASK_PHASES)[number] }
  | ({
      subject: "task";
      child: Id<P, "agent">;
      childAttemptId: Id<P, "attempt">;
    } & ({ phase: "collected" } | { phase: "waiting"; waitingFor: "child" }))
  | { subject: "provider"; phase: (typeof CALL_PHASES)[number]; call: Id<P, "call"> }
  | {
      subject: "tool";
      phase: (typeof TOOL_PHASES)[number];
      call: Id<P, "call">;
      tool: (typeof TOOLS)[number];
    }
);
type Observation = { subject: "observation"; phase: "gap" | "unavailable" };
type Activity<P extends boolean> = Stamp<P> & (Observation | (Context<P> & Fact<P>));
export type ActivityContext = Readonly<Context<false>>;
export type ActivityFact = Readonly<Fact<false>>;
export type ActivityInput = Readonly<Activity<false>>;
type Reason = "invalid_stamp" | "invalid_scope" | "invalid_activity" | "too_large";
type Failure = Partial<Stamp<true>> & {
  subject: "observation";
  phase: "unavailable";
  reason: Reason;
};
export type PublicActivity = Readonly<
  Record<string, unknown> & { version: 1 } & (Activity<true> | Failure)
>;

// Consulta um número fixo de propriedades próprias. Nem enumera nem serializa a entrada.
const ACCESSOR = Symbol("accessor");
function field(input: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(input, key);
  if (descriptor === undefined) return undefined;
  return Object.hasOwn(descriptor, "value") ? descriptor.value : ACCESSOR;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return allowed.some((item) => item === value);
}

function natural(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readStamp(input: object): Stamp<true> | undefined {
  const origin = ActivityId.read(field(input, "origin"), "origin");
  const seq = field(input, "seq");
  const occurredAtMs = field(input, "occurredAtMs");
  if (!origin || !natural(seq) || !natural(occurredAtMs) || occurredAtMs > 8_640_000_000_000_000)
    return undefined;
  return { origin, seq, occurredAtMs };
}

// Ausência e referência inválida são diferentes. Só a primeira permite omitir o vínculo.
function optionalId(
  input: object,
  key: "parent" | "run" | "segment" | "step",
): string | undefined | false {
  const value = field(input, key);
  if (value === undefined) return undefined;
  return ActivityId.read(value, key === "parent" ? "agent" : key) ?? false;
}

function readContext(input: object): Context<true> | undefined {
  const profile = ActivityId.read(field(input, "profile"), "profile");
  const session = ActivityId.read(field(input, "session"), "session");
  const turn = ActivityId.read(field(input, "turn"), "turn");
  const task = ActivityId.read(field(input, "task"), "task");
  const attemptId = ActivityId.read(field(input, "attemptId"), "attempt");
  const attempt = field(input, "attempt");
  if (
    !profile ||
    !session ||
    !turn ||
    !task ||
    !attemptId ||
    (attempt !== undefined && !natural(attempt))
  )
    return undefined;
  const common = {
    profile,
    session,
    turn,
    task,
    attemptId,
    ...(attempt === undefined ? {} : { attempt }),
  };
  const relation = field(input, "relation");
  const value = field(input, "agent");
  const agent = value === null ? null : ActivityId.read(value, "agent");
  const parent = optionalId(input, "parent");
  if (agent === undefined || parent === false || agent === parent) return undefined;
  const run = optionalId(input, "run");
  const segment = optionalId(input, "segment");
  const step = optionalId(input, "step");
  if (relation === "workflow") {
    if (!run || segment === false || step === false) return undefined;
    return {
      ...common,
      relation,
      agent,
      run,
      ...(parent ? { parent } : {}),
      ...(segment ? { segment } : {}),
      ...(step ? { step } : {}),
    };
  }
  if (agent === null || run !== undefined || segment !== undefined || step !== undefined)
    return undefined;
  if (relation === "direct" && parent) return { ...common, relation, agent, parent };
  if (relation === "root" && parent === undefined) return { ...common, relation, agent };
  return undefined;
}

/** Fixa os vínculos do turno sem copiar dados livres ou executar acessores do host. */
export function snapshotActivityContext(input: ActivityContext): ActivityContext {
  if (!record(input) || !readContext(input)) throw new Error("Contexto de atividade inválido");
  const scope: Record<string, unknown> = {};
  for (const key of [
    "profile",
    "session",
    "turn",
    "task",
    "agent",
    "attemptId",
    "attempt",
    "relation",
    "parent",
    "run",
    "segment",
    "step",
  ]) {
    const value = field(input, key);
    if (value !== undefined) scope[key] = value;
  }
  return Object.freeze(scope) as ActivityContext;
}

function readFact(input: object, context: Context<true>): Fact<true> | undefined {
  const subject = field(input, "subject");
  const phase = field(input, "phase");
  const waitingFor = field(input, "waitingFor");
  if (waitingFor !== undefined && (phase !== "waiting" || !oneOf(waitingFor, WAITS)))
    return undefined;
  const wait = waitingFor === undefined ? {} : { waitingFor };
  const handle = field(input, "call");
  const tool = field(input, "tool");
  const childHandle = field(input, "child");
  const attemptHandle = field(input, "childAttemptId");
  if (childHandle !== undefined || attemptHandle !== undefined || phase === "collected") {
    if (
      subject !== "task" ||
      context.relation !== "root" ||
      handle !== undefined ||
      tool !== undefined
    )
      return undefined;
    const child = ActivityId.read(childHandle, "agent");
    const childAttemptId = ActivityId.read(attemptHandle, "attempt");
    if (
      !child ||
      child === context.agent ||
      !childAttemptId ||
      childAttemptId === context.attemptId
    )
      return undefined;
    if (phase === "collected") return { subject, phase, child, childAttemptId };
    if (phase === "waiting" && waitingFor === "child")
      return { subject, phase, waitingFor, child, childAttemptId };
    return undefined;
  }
  if (subject === "task" && oneOf(phase, TASK_PHASES) && handle === undefined && tool === undefined)
    return { subject, phase, ...wait };
  const call = ActivityId.read(handle, "call");
  if (!call) return undefined;
  if (subject === "provider" && oneOf(phase, CALL_PHASES) && tool === undefined)
    return { subject, phase, call, ...wait };
  if (subject === "tool" && oneOf(phase, TOOL_PHASES) && oneOf(tool, TOOLS))
    return { subject, phase, call, tool, ...wait };
  return undefined;
}

function unavailable(reason: Reason, stamp?: Stamp<true>): PublicActivity {
  return Object.freeze({
    version: 1,
    ...stamp,
    subject: "observation",
    phase: "unavailable",
    reason,
  });
}

function record(value: unknown): value is object {
  return typeof value === "object" && value !== null && !isProxy(value) && !Array.isArray(value);
}

/** Fronteira pura de publicação. Até a fila em memória só recebe o retorno. */
export function projectActivity(input: unknown): PublicActivity {
  if (!record(input)) return unavailable("invalid_stamp");
  const stamp = readStamp(input);
  if (!stamp) return unavailable("invalid_stamp");
  if (field(input, "subject") === "observation") {
    const phase = field(input, "phase");
    if (phase !== "gap" && phase !== "unavailable") return unavailable("invalid_activity", stamp);
    return Object.freeze({ version: 1, ...stamp, subject: "observation", phase });
  }
  return projectFact(stamp, input, input);
}

/** A mesma projeção para um produtor com fontes separadas. Espalhar os objetos
 * antes de filtrar executaria acessores e deixaria o fato trocar o perfil. */
export function projectActivityFact(
  source: Stamp<false>,
  context: ActivityContext,
  fact: ActivityFact,
): PublicActivity {
  const stamp = record(source) ? readStamp(source) : undefined;
  if (!stamp) return unavailable("invalid_stamp");
  return projectFact(stamp, context, fact);
}

function projectFact(stamp: Stamp<true>, scope: unknown, details: unknown): PublicActivity {
  const context = record(scope) ? readContext(scope) : undefined;
  if (!context) return unavailable("invalid_scope", stamp);
  const fact = record(details) ? readFact(details, context) : undefined;
  if (!fact) return unavailable("invalid_activity", stamp);
  const event = Object.freeze({ version: 1 as const, ...stamp, ...context, ...fact });
  if (Buffer.byteLength(JSON.stringify(event)) > ACTIVITY_EVENT_BYTES)
    return unavailable("too_large", stamp);
  return event;
}
