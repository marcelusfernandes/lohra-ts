import { resolveProfileCapacity } from "../config/profile-capacity.js";

export const MAX_CAPACITY_QUEUE = 1024;
const PRIORITY_BURST = 2;

export interface CapacityRequest {
  readonly id: string;
  readonly origin: string;
  readonly sequence: number;
  readonly kind: "http" | "tool";
  readonly eligible: boolean;
}

export interface CapacitySlot {
  readonly id: string;
  readonly state: "reserved" | "active" | "uncertain";
}

export interface CapacityRotation {
  readonly normal: readonly string[];
  readonly priority: readonly string[];
  readonly streak: number;
}

export interface CapacitySnapshot {
  readonly limit: number;
  readonly queue: readonly CapacityRequest[];
  readonly occupied: readonly CapacitySlot[];
  readonly rotation?: CapacityRotation;
}

export interface CapacityDecision {
  readonly selected: string | null;
  readonly rotation: CapacityRotation;
}

function check(valid: boolean): asserts valid {
  if (!valid) throw new Error("CAPACITY_STATE_INVALID");
}

function record(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function list(value: unknown): boolean {
  return Array.isArray(value);
}

export function validCapacityId(value: unknown): boolean {
  return typeof value === "string" && value.length <= 128 && /^[A-Za-z0-9_.:-]+$/u.test(value);
}

function uniqueId(ids: Set<string>, id: string): void {
  check(validCapacityId(id) && !ids.has(id));
  ids.add(id);
}

function validateRotation(rotation: CapacityRotation): void {
  check(record(rotation) && list(rotation.normal) && list(rotation.priority));
  check(rotation.normal.length + rotation.priority.length <= MAX_CAPACITY_QUEUE);
  check(
    Number.isInteger(rotation.streak) && rotation.streak >= 0 && rotation.streak <= PRIORITY_BURST,
  );
  const previous = new Set<string>();
  for (const id of rotation.normal) uniqueId(previous, id);
  for (const id of rotation.priority) uniqueId(previous, id);
}

function validatedPriorities(priorityOrigins: readonly string[]): ReadonlySet<string> {
  check(list(priorityOrigins) && priorityOrigins.length <= MAX_CAPACITY_QUEUE);
  const priorities = new Set<string>();
  for (const id of priorityOrigins) uniqueId(priorities, id);
  return priorities;
}

function validateSnapshot(snapshot: CapacitySnapshot): void {
  check(record(snapshot) && list(snapshot.queue) && list(snapshot.occupied));
  const limit = resolveProfileCapacity(snapshot.limit);
  if (limit === null) throw new Error("CAPACITY_LIMIT_INVALID");
  if (snapshot.queue.length > MAX_CAPACITY_QUEUE) throw new Error("CAPACITY_QUEUE_FULL");
  check(snapshot.occupied.length <= limit);
  const ids = new Set<string>();
  for (const slot of snapshot.occupied) {
    check(record(slot) && ["reserved", "active", "uncertain"].includes(slot.state));
    uniqueId(ids, slot.id);
  }
  for (const item of snapshot.queue) {
    check(record(item) && validCapacityId(item.origin));
    uniqueId(ids, item.id);
    check(Number.isSafeInteger(item.sequence) && item.sequence >= 0);
    check(["http", "tool"].includes(item.kind));
    check(typeof item.eligible === "boolean");
  }
}

/** Um candidato por origem. O id ASCII desempata sequências sem usar a localidade do processo. */
function candidates(queue: readonly CapacityRequest[]): Map<string, string> {
  const eligible = queue.filter((item) => item.eligible);
  eligible.sort((a, b) => a.sequence - b.sequence || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const first = new Map<string, string>();
  for (const { origin, id } of eligible) {
    if (!first.has(origin)) first.set(origin, id);
  }
  return first;
}

/** Reconcilia saídas e reentradas mesmo quando há vaga. Não consome uma oportunidade. */
export function reconcileCapacity(
  snapshot: CapacitySnapshot,
  priorityOrigins: readonly string[] = [],
): CapacityRotation {
  return decide(snapshot, priorityOrigins, false).rotation;
}

/**
 * Uma decisão por vaga. O host atesta origens, elegibilidade e prioridades,
 * e deve revalidar limites, posse e autorização antes de iniciar o trabalho.
 * Persistir a rotação junto com a reserva, inclusive ao reconciliar saídas
 * sem vaga. Uma escolha isolada não concede permissão nem reserva.
 */
export function selectCapacity(
  snapshot: CapacitySnapshot,
  priorityOrigins: readonly string[] = [],
): CapacityDecision {
  return decide(snapshot, priorityOrigins, true);
}

function decide(
  snapshot: CapacitySnapshot,
  priorityOrigins: readonly string[],
  choose: boolean,
): CapacityDecision {
  validateSnapshot(snapshot);
  const { limit, queue, occupied, rotation = { normal: [], priority: [], streak: 0 } } = snapshot;
  validateRotation(rotation);
  const prioritySet = validatedPriorities(priorityOrigins);
  const first = candidates(queue);

  // A promoção de quem já aguarda na classe comum vale para a próxima
  // volta. Revogar é imediato. Assim, alternar a classe externamente não
  // pode reenfileirar a mesma sessão indefinidamente antes de sua vez.
  const normal = rotation.normal.filter((id) => first.has(id));
  const priority = rotation.priority.filter((id) => first.has(id) && prioritySet.has(id));
  const waiting = new Set([...normal, ...priority]);
  for (const origin of first.keys()) {
    if (waiting.has(origin)) continue;
    const line = prioritySet.has(origin) ? priority : normal;
    line.push(origin);
  }

  let streak = rotation.streak;
  if (!choose || occupied.length === limit || first.size === 0) {
    return { selected: null, rotation: { normal, priority, streak } };
  }
  const prefer = priority.length > 0 && (normal.length === 0 || streak < PRIORITY_BURST);
  const origin = (prefer ? priority : normal).shift();
  check(origin !== undefined);
  const selected = first.get(origin);
  check(selected !== undefined);
  const next = prioritySet.has(origin) ? priority : normal;
  next.push(origin);
  streak = prefer ? Math.min(streak + 1, PRIORITY_BURST) : 0;
  return { selected, rotation: { normal, priority, streak } };
}
