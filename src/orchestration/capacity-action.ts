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

type CapacityCleanupCode = "CAPACITY_CLEANUP_UNCONFIRMED" | "CAPACITY_CLEANUP_FAILED";

class CapacityCleanupFailure extends CapacityFailure {
  constructor(
    readonly code: CapacityCleanupCode,
    readonly companion?: CapacityCleanupCode,
  ) {
    super(code);
  }
}

export function capacityCleanupFailures(error: unknown): readonly CapacityCleanupFailure[] {
  const failure =
    error instanceof CapacityCleanupFailure
      ? error
      : new CapacityCleanupFailure("CAPACITY_CLEANUP_FAILED");
  return failure.companion === undefined
    ? [failure]
    : [failure, new CapacityCleanupFailure(failure.companion)];
}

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
  capture?: TrackCleanup,
  enqueued?: () => void,
): Promise<CapacityTicket> {
  checkCapacity(context);
  const { repo, origin, signal, wait = { attempts: 120, intervalMs: 250 } } = context;
  const ticket = repo.enqueue({ id: randomUUID(), origin, kind });
  enqueued?.();
  const reserved = await waitForCapacity(repo, ticket, {
    ...wait,
    ...(signal === undefined ? {} : { signal }),
    check: () => {
      checkCapacity(context);
    },
    onCleanupFailure: () => {
      const failure = new CapacityCleanupFailure("CAPACITY_CLEANUP_FAILED");
      if (capture) capture(Promise.reject(failure));
      else process.emitWarning(failure.code);
    },
  });
  if (!reserved) {
    checkCapacity(context);
    throw new CapacityFailure("CAPACITY_WAIT_EXHAUSTED");
  }
  return ticket;
}

function finish(
  repo: CapacityRepository,
  ticket: CapacityTicket,
  confirmed: boolean,
): CapacityCleanupFailure | undefined {
  try {
    if (confirmed ? repo.complete(ticket) : repo.uncertain(ticket)) return undefined;
  } catch {
    // A origem da falha é conhecida. A mensagem do banco pode conter dados do host.
  }
  return new CapacityCleanupFailure("CAPACITY_CLEANUP_FAILED");
}

function cancelReservation(
  repo: CapacityRepository,
  ticket: CapacityTicket,
): CapacityCleanupFailure | undefined {
  try {
    if (repo.cancel(ticket)) return undefined;
  } catch {
    // A mensagem do banco pode conter dados do host.
  }
  return new CapacityCleanupFailure("CAPACITY_CLEANUP_FAILED");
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
    ticket = await reserve(context, kind, capture);
  } catch (error) {
    throw safe(error);
  }
  const { repo } = context;
  try {
    checkCapacity(context);
    if (!repo.start(ticket)) throw new CapacityFailure("CAPACITY_START_REFUSED");
  } catch (error) {
    const failure = cancelReservation(repo, ticket);
    if (failure) {
      if (!capture) throw failure;
      capture(Promise.reject(failure));
    }
    throw safe(error);
  }

  return runActive(
    repo,
    ticket,
    async (track) => {
      // O lock SQLite do início pode ter consumido o restante do prazo.
      checkCapacity(context);
      return perform(track);
    },
    capture,
  );
}

type Outcome<T> = { value: T } | { error: unknown };

async function runActive<T>(
  repo: CapacityRepository,
  ticket: CapacityTicket,
  perform: (track: TrackCleanup) => Promise<T>,
  capture?: TrackCleanup,
  finished?: (outcome: Outcome<T>, confirmed: boolean) => void,
): Promise<T> {
  const cleanups: Promise<boolean>[] = [];
  let outcome: Outcome<T>;
  try {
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
    const failure = finish(repo, ticket, true);
    finished?.(outcome, failure === undefined);
    if (failure) {
      if (!capture) throw failure;
      capture(Promise.reject(failure));
      if ("value" in outcome) throw failure;
    }
  } else {
    // Conserve a falha lógica enquanto o dono aguarda a limpeza física.
    const settlement = Promise.all(cleanups).then((results) => {
      const confirmed = results.every(Boolean);
      const writeFailure = finish(repo, ticket, confirmed);
      finished?.(outcome, confirmed && writeFailure === undefined);
      const failure = confirmed
        ? writeFailure
        : new CapacityCleanupFailure("CAPACITY_CLEANUP_UNCONFIRMED", writeFailure?.code);
      if (!failure) return;
      if (capture) throw failure;
      for (const cause of capacityCleanupFailures(failure)) process.emitWarning(cause.code);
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

type ToolCompletion = "denied" | "cancelled" | "failed" | "succeeded" | "uncertain";

export type ToolCapacityTransition = Readonly<
  { phase: "queued" | "reserved" | "entered" } | { phase: "finished"; outcome: ToolCompletion }
>;

export type EnterTool = (execute: (track: TrackCleanup) => Promise<string>) => Promise<string>;

function refusedTool(error: unknown): ToolCompletion {
  if (!(error instanceof CapacityFailure)) return "failed";
  if (error.message === "CAPACITY_CANCELLED") return "cancelled";
  if (error.message === "CAPACITY_COORDINATOR_FAILED") return "failed";
  return "denied";
}

function toolCompletion(outcome: Outcome<string>, confirmed: boolean): ToolCompletion {
  if (!confirmed) return "uncertain";
  if ("error" in outcome || outcome.value.startsWith('{"error":')) return "failed";
  return "succeeded";
}

/** O despacho composto recebe a reserva. Somente o último encaminhamento,
 * imediatamente antes do executor, pode consumi-la. */
export async function runToolCapacityAction(
  context: CapacityContext,
  coordinate: boolean,
  dispatch: (enter: EnterTool) => Promise<string>,
  observe?: (transition: ToolCapacityTransition) => void,
): Promise<string> {
  const { repo } = context;
  let ticket: CapacityTicket | undefined;
  const admission: {
    phase: "waiting" | "attempted" | "started" | "entered";
    closed: boolean;
  } = { phase: "waiting", closed: false };
  const done = (status: ToolCompletion) => {
    observe?.({ phase: "finished", outcome: status });
  };
  const enter: EnterTool = async (execute) => {
    if (admission.closed || admission.phase !== "waiting")
      throw new CapacityFailure("CAPACITY_ENTRY_REFUSED");
    admission.phase = "attempted";
    try {
      checkCapacity(context);
      if (ticket !== undefined) {
        if (!repo.start(ticket)) throw new CapacityFailure("CAPACITY_START_REFUSED");
        admission.phase = "started";
        checkCapacity(context);
      }
    } catch (error) {
      throw safe(error);
    }
    admission.phase = "entered";
    observe?.({ phase: "entered" });
    if (ticket !== undefined) {
      // A execução vive independentemente da promessa de quem a chamou.
      return runActive(repo, ticket, execute, undefined, (result, confirmed) => {
        done(toolCompletion(result, confirmed));
      });
    }
    try {
      const value = await execute(() => {
        // Coordenadores não possuem uma vaga para baixar.
      });
      done(toolCompletion({ value }, true));
      return value;
    } catch (error) {
      done("failed");
      throw error;
    }
  };

  let result: Outcome<string>;
  try {
    if (!coordinate) {
      try {
        ticket = await reserve(
          context,
          "tool",
          undefined,
          observe &&
            (() => {
              observe({ phase: "queued" });
            }),
        );
      } catch (error) {
        throw safe(error);
      }
      observe?.({ phase: "reserved" });
    }
    checkCapacity(context);
    result = { value: await dispatch(enter) };
  } catch (error) {
    result = { error };
  }

  admission.closed = true;
  if (admission.phase !== "entered") {
    if (ticket !== undefined) {
      const failure =
        admission.phase === "started"
          ? finish(repo, ticket, true)
          : cancelReservation(repo, ticket);
      if (failure) {
        done("uncertain");
        throw failure;
      }
    }
    done("error" in result ? refusedTool(result.error) : "denied");
  }
  if ("error" in result) throw result.error;
  return result.value;
}
