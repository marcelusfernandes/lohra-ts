import { randomUUID } from "node:crypto";

import type { CapacityRepository, CapacityTicket } from "../state/capacity-repository.js";
import { waitForCapacity, type CapacityWait } from "./capacity-wait.js";

/** Dados privados do host. canStart consulta autorização, sessão e limites
 * locais vigentes, inclusive quando a admissão precisou esperar. */
export interface CapacityContext {
  readonly repo: CapacityRepository;
  readonly origin: string;
  readonly canStart: () => boolean;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
  readonly wait?: Pick<CapacityWait, "attempts" | "intervalMs">;
  /** Inclui a escrita final da tentativa HTTP e pode sobreviver ao resultado lógico. */
  readonly trackSettlement?: TrackCleanup;
}

/** Restrição por chamada. A chave local atravessa os adaptadores, mas não
 * pode vir do JSON da ferramenta nem ser serializada no pedido ao modelo. */
export const localCapacity = Symbol("localCapacity");
export interface LocalCapacity {
  readonly [localCapacity]?: CapacityContext;
}

/** O executor registra, antes de devolver o resultado, uma limpeza que
 * possa continuar depois dele. Rejeição jamais comprova o término. */
export type TrackCleanup = (cleanup: Promise<void>) => void;

class CapacityFailure extends Error {}

function safe(error: unknown): CapacityFailure {
  return error instanceof CapacityFailure
    ? error
    : new CapacityFailure("CAPACITY_COORDINATOR_FAILED");
}

/** Na fronteira JS, inclusive uma Promise é truthy. Somente true autoriza. */
function authorized(value: unknown): boolean {
  return value === true;
}

export type CapacityGuard = Partial<Pick<CapacityContext, "signal" | "deadlineMs" | "canStart">>;

/** Uma tentativa pode atravessar mais de um adaptador do host. Preserve
 * todos os vetos e o menor prazo, sem criar uma segunda reserva. */
export function mergeCapacity(
  context: CapacityContext,
  previous: CapacityContext | undefined,
  guard: CapacityGuard,
): CapacityContext {
  if (previous && (previous.repo !== context.repo || previous.origin !== context.origin)) {
    throw new CapacityFailure("CAPACITY_CONTEXT_CONFLICT");
  }
  const signals = [context.signal, previous?.signal, guard.signal].filter((s) => s !== undefined);
  const deadlines = [context.deadlineMs, previous?.deadlineMs, guard.deadlineMs].filter(
    (d) => d !== undefined,
  );
  const ownSettlement = context.trackSettlement;
  const inheritedSettlement = previous?.trackSettlement;
  const trackSettlement =
    ownSettlement && inheritedSettlement && ownSettlement !== inheritedSettlement
      ? (settlement: Promise<void>) => {
          ownSettlement(settlement);
          inheritedSettlement(settlement);
        }
      : (ownSettlement ?? inheritedSettlement);
  return {
    ...context,
    ...(trackSettlement === undefined ? {} : { trackSettlement }),
    ...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
    ...(deadlines.length
      ? { deadlineMs: deadlines.every(Number.isFinite) ? Math.min(...deadlines) : NaN }
      : {}),
    canStart: () =>
      authorized(context.canStart()) &&
      (!previous || previous === context || authorized(previous.canStart())) &&
      (guard.canStart === undefined || authorized(guard.canStart())),
  };
}

export function isCapacityDeadline(error: unknown): boolean {
  return error instanceof CapacityFailure && error.message === "CAPACITY_DEADLINE";
}

export function checkCapacity(context: CapacityContext): void {
  try {
    if (!authorized(context.canStart())) throw new CapacityFailure("CAPACITY_DENIED");
    if (context.signal?.aborted) {
      const cancelled = new CapacityFailure("CAPACITY_CANCELLED");
      cancelled.name = "AbortError";
      throw cancelled;
    }
    const deadline = context.deadlineMs;
    if (deadline !== undefined && !(Number.isFinite(deadline) && Date.now() < deadline))
      throw new CapacityFailure("CAPACITY_DEADLINE");
  } catch (error) {
    throw safe(error);
  }
}

async function reserve(
  context: CapacityContext,
  kind: CapacityTicket["kind"],
): Promise<CapacityTicket> {
  checkCapacity(context);
  const { repo, origin, signal, wait = { attempts: 120, intervalMs: 250 } } = context;
  const ticket = repo.enqueue({ id: randomUUID(), origin, kind });
  const reserved = await waitForCapacity(repo, ticket, {
    ...wait,
    ...(signal === undefined ? {} : { signal }),
    check: () => {
      checkCapacity(context);
    },
  });
  if (!reserved) {
    checkCapacity(context);
    throw new CapacityFailure("CAPACITY_WAIT_EXHAUSTED");
  }
  return ticket;
}

function finish(repo: CapacityRepository, ticket: CapacityTicket, confirmed: boolean): void {
  try {
    const changed = confirmed ? repo.complete(ticket) : repo.uncertain(ticket);
    if (!changed) throw new CapacityFailure("CAPACITY_CLEANUP_FAILED");
  } catch {
    throw new CapacityFailure("CAPACITY_CLEANUP_FAILED");
  }
}

/** Uma reserva por tentativa física. A baixa continua se o chamador deixa de
 * aguardar o resultado. Registre o trabalho no host antes de qualquer envio. */
export function runCapacityAction<T>(
  context: CapacityContext,
  kind: CapacityTicket["kind"],
  perform: (track: TrackCleanup) => Promise<T>,
): Promise<T> {
  const observe = kind === "http" ? context.trackSettlement : undefined;
  if (!observe) return runAttempt(context, kind, perform);
  let cleanup: Promise<void> | undefined;
  const capture: TrackCleanup = (settlement) => {
    cleanup = settlement;
  };
  const result = runAttempt(context, kind, perform, capture);
  const settled = () => cleanup;
  observe(result.then(settled, settled));
  return result;
}

async function runAttempt<T>(
  context: CapacityContext,
  kind: CapacityTicket["kind"],
  perform: (track: TrackCleanup) => Promise<T>,
  capture?: TrackCleanup,
): Promise<T> {
  let ticket: CapacityTicket;
  try {
    ticket = await reserve(context, kind);
  } catch (error) {
    throw safe(error);
  }
  const { repo } = context;
  try {
    checkCapacity(context);
    if (!repo.start(ticket)) throw new CapacityFailure("CAPACITY_START_REFUSED");
  } catch (error) {
    try {
      if (!repo.cancel(ticket)) throw new CapacityFailure("CAPACITY_CLEANUP_FAILED");
    } catch {
      const failure = new CapacityFailure("CAPACITY_CLEANUP_FAILED");
      if (!capture) throw failure;
      capture(Promise.reject(failure));
    }
    throw safe(error);
  }

  const cleanups: Promise<boolean>[] = [];
  let outcome: { value: T } | { error: unknown };
  try {
    // O lock SQLite do início pode ter consumido o restante do prazo.
    checkCapacity(context);
    const value = await perform((cleanup) => {
      cleanups.push(
        cleanup.then(
          () => true,
          () => false,
        ),
      );
    });
    outcome = { value };
  } catch (error) {
    outcome = { error };
  }

  if (cleanups.length === 0) {
    try {
      finish(repo, ticket, true);
    } catch (error) {
      const failure = safe(error);
      if (!capture) throw failure;
      capture(Promise.reject(failure));
      if ("value" in outcome) throw failure;
    }
  } else {
    // Conserve a falha lógica enquanto o dono aguarda a limpeza física.
    const settlement = Promise.all(cleanups).then((results) => {
      const confirmed = results.every(Boolean);
      finish(repo, ticket, confirmed);
      if (!confirmed) {
        const failure = new CapacityFailure("CAPACITY_CLEANUP_UNCONFIRMED");
        if (capture) throw failure;
        process.emitWarning(failure.message);
      }
    });
    if (capture) capture(settlement);
    else
      void settlement.catch(() => {
        process.emitWarning("CAPACITY_CLEANUP_FAILED");
      });
  }
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
}
