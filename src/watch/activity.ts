import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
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
  #value: string = randomUUID();

  public constructor(public readonly kind: K) {
    Object.freeze(this);
  }

  /** Cada observador de workflow guarda só a sua fábrica. O chamador não
   * escolhe a chave nem o valor público. Outra fábrica não reproduz os IDs. */
  public static workflowIds() {
    return ActivityId.workflowReferences(randomBytes(32));
  }

  private static workflowReferences(key: Buffer) {
    return Object.freeze({
      run: (source: string) => ActivityId.derived(key, "run", source),
      task: (source: string) => ActivityId.derived(key, "task", source),
      step: (source: string) => ActivityId.derived(key, "step", source),
    });
  }

  /** O domínio é a geração do registro de um perfil, lida da base local. */
  public static profileIds(generation: string) {
    const key = Buffer.from(generation, "hex");
    return Object.freeze({
      profile: ActivityId.derived(key, "profile", ""),
      session: (source: string) => ActivityId.derived(key, "session", source),
      agent: (source: string) => ActivityId.derived(key, "agent", source),
      workflow: ActivityId.workflowReferences(key),
    });
  }

  private static derived<K extends Scope>(key: Buffer, kind: K, source: string): ActivityId<K> {
    const digest = createHmac("sha256", key)
      .update(JSON.stringify([kind, source]))
      .digest();
    digest.writeUInt8((digest.readUInt8(6) & 0x0f) | 0x40, 6);
    digest.writeUInt8((digest.readUInt8(8) & 0x3f) | 0x80, 8);
    const hex = digest.toString("hex", 0, 16);
    const id = new ActivityId(kind);
    id.#value = [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20),
    ].join("-");
    return id;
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
  childSession?: Id<P, "session">;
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
type Observation =
  | { subject: "observation"; phase: "gap" | "unavailable" }
  | { subject: "observation"; phase: "gap"; reason: "capacity" };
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

function privateId(value: unknown, kind: Scope): string | undefined {
  return ActivityId.read(value, kind);
}

function readStamp(input: object, readId = privateId): Stamp<true> | undefined {
  const origin = readId(field(input, "origin"), "origin");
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
  readId: typeof ActivityId.read,
): string | undefined | false {
  const value = field(input, key);
  if (value === undefined) return undefined;
  return readId(value, key === "parent" ? "agent" : key) ?? false;
}

function readContext(input: object, readId = privateId): Context<true> | undefined {
  const profile = readId(field(input, "profile"), "profile");
  const session = readId(field(input, "session"), "session");
  const childValue = field(input, "childSession");
  const childSession = childValue === undefined ? undefined : readId(childValue, "session");
  const turn = readId(field(input, "turn"), "turn");
  const task = readId(field(input, "task"), "task");
  const attemptId = readId(field(input, "attemptId"), "attempt");
  const attempt = field(input, "attempt");
  if (
    !profile ||
    !session ||
    !turn ||
    (childValue !== undefined && (!childSession || childSession === session)) ||
    !task ||
    !attemptId ||
    (attempt !== undefined && !natural(attempt))
  )
    return undefined;
  const common = {
    profile,
    session,
    ...(childSession ? { childSession } : {}),
    turn,
    task,
    attemptId,
    ...(attempt === undefined ? {} : { attempt }),
  };
  const relation = field(input, "relation");
  const value = field(input, "agent");
  const agent = value === null ? null : readId(value, "agent");
  const parent = optionalId(input, "parent", readId);
  if (agent === undefined || parent === false || agent === parent) return undefined;
  const run = optionalId(input, "run", readId);
  const segment = optionalId(input, "segment", readId);
  const step = optionalId(input, "step", readId);
  if (relation === "workflow") {
    if (!run || segment === false || step === false || (childSession && agent === null))
      return undefined;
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
  if (relation === "root" && parent === undefined && childSession === undefined)
    return { ...common, relation, agent };
  return undefined;
}

/** Fixa os vínculos do turno sem copiar dados livres ou executar acessores do host. */
export function snapshotActivityContext(input: ActivityContext): ActivityContext {
  if (!record(input) || !readContext(input)) throw new Error("Contexto de atividade inválido");
  const scope: Record<string, unknown> = {};
  for (const key of [
    "profile",
    "session",
    "childSession",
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
  return decodeFact(input, context, privateId);
}

function decodeFact(
  input: object,
  context: Context<true>,
  readId: typeof privateId,
): Fact<true> | undefined {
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
    const child = readId(childHandle, "agent");
    const childAttemptId = readId(attemptHandle, "attempt");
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
  const call = readId(handle, "call");
  if (!call) return undefined;
  if (subject === "provider" && oneOf(phase, CALL_PHASES) && tool === undefined)
    return { subject, phase, call, ...wait };
  if (subject === "tool" && oneOf(phase, TOOL_PHASES) && oneOf(tool, TOOLS))
    return { subject, phase, call, tool, ...wait };
  return undefined;
}

// A escrita só aceita o objeto congelado que passou por esta fronteira.
// A marca não vai para o JSON e não conserva eventos em memória.
const tokens = new WeakMap<object, object>();
const projected = new WeakMap<PublicActivity, object>();
function mark(source: object, event: PublicActivity): PublicActivity {
  // readStamp já validou a referência. Guardar só uma marca opaca, sem
  // reter a entrada, o contexto ou a própria referência na fila.
  const key = field(source, "origin") as object;
  const token = tokens.get(key) ?? Object.freeze({});
  tokens.set(key, token);
  projected.set(event, token);
  return event;
}

export function projectionOrigin(event: PublicActivity): object | undefined {
  return projected.get(event);
}

// O leitor revalida o formato, sem conceder a marca de escrita.
export function storedActivity(value: unknown): PublicActivity {
  const uuid = (id: unknown) =>
    typeof id === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(id)
      ? id
      : undefined;
  if (!record(value)) throw new Error("activity: payload");
  const stamp = readStamp(value, uuid);
  if (!stamp) throw new Error("activity: stamp");
  const common = { version: 1 as const, ...stamp };
  if (field(value, "subject") === "observation") {
    const phase = field(value, "phase");
    const reason = field(value, "reason");
    const base = { ...common, subject: "observation" as const };
    if (
      phase === "unavailable" &&
      oneOf(reason, ["invalid_scope", "invalid_activity", "too_large"] as const)
    ) {
      const failure = { ...base, phase, reason } as const;
      if (isDeepStrictEqual(value, failure)) return Object.freeze(failure);
    }
    if (phase === "gap" && reason === "capacity") {
      const gap = { ...base, phase, reason } as const;
      if (isDeepStrictEqual(value, gap)) return Object.freeze(gap);
    }
    if (phase === "gap" || phase === "unavailable") {
      const observation = { ...base, phase } as const;
      if (isDeepStrictEqual(value, observation)) return Object.freeze(observation);
    }
  } else {
    const context = readContext(value, uuid);
    const fact = context && decodeFact(value, context, uuid);
    if (context && fact) {
      const event = { ...common, ...context, ...fact };
      if (isDeepStrictEqual(value, event)) return Object.freeze(event);
    }
  }
  throw new Error("activity: payload");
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
    if (phase !== "gap" && phase !== "unavailable")
      return mark(input, unavailable("invalid_activity", stamp));
    return mark(input, Object.freeze({ version: 1, ...stamp, subject: "observation", phase }));
  }
  return mark(input, projectFact(stamp, input, input));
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
  return mark(source, projectFact(stamp, context, fact));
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
