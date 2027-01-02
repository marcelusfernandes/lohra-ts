import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";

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
export function capacityAuthorized(value: unknown): boolean {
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
      capacityAuthorized(context.canStart()) &&
      (!previous || previous === context || capacityAuthorized(previous.canStart())) &&
      (guard.canStart === undefined || capacityAuthorized(guard.canStart())),
  };
}

export function isCapacityDeadline(error: unknown): boolean {
  return error instanceof CapacityFailure && error.message === "CAPACITY_DEADLINE";
}

function cancelledCapacity(): CapacityFailure {
  const cancelled = new CapacityFailure("CAPACITY_CANCELLED");
  cancelled.name = "AbortError";
  return cancelled;
}

function capacityTimingVeto({ signal, deadlineMs }: CapacityContext): CapacityFailure | undefined {
  if (signal?.aborted) return cancelledCapacity();
  if (deadlineMs !== undefined && !(Number.isFinite(deadlineMs) && Date.now() < deadlineMs))
    return new CapacityFailure("CAPACITY_DEADLINE");
  return undefined;
}

function capacityVeto(context: CapacityContext): CapacityFailure | undefined {
  if (!capacityAuthorized(context.canStart())) return new CapacityFailure("CAPACITY_DENIED");
  return capacityTimingVeto(context);
}

export function checkCapacity(context: CapacityContext): void {
  try {
    const veto = capacityVeto(context);
    if (veto !== undefined) throw veto;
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
  finished?: (outcome: Outcome<T>, confirmed: boolean, rejection?: CapacityCleanupFailure) => void,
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
    finished?.(outcome, failure === undefined, failure);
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

export type EnterTool = (
  execute: (track: TrackCleanup) => Promise<string>,
  guard: {
    readonly signal: AbortSignal | undefined;
    readonly refusal: () => (() => Promise<string>) | undefined;
  },
) => Promise<string>;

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

/** Mantém só uma espera de prazo e um listener enquanto não há ingresso. */
function watchPreflight(
  { signal, deadlineMs }: CapacityContext,
  interrupt: (error: CapacityFailure) => void,
): () => void {
  const abort =
    signal === undefined
      ? undefined
      : addAbortListener(signal, () => {
          interrupt(cancelledCapacity());
        });

  let timer: ReturnType<typeof setTimeout> | undefined;
  if (deadlineMs !== undefined) {
    const schedule = () => {
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0) interrupt(new CapacityFailure("CAPACITY_DEADLINE"));
      else timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
    };
    schedule();
  }
  return () => {
    abort?.[Symbol.dispose]();
    clearTimeout(timer);
  };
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
  let rejectPreflight!: (error: CapacityFailure) => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    rejectPreflight = reject;
  });
  const interrupt = (error: CapacityFailure) => {
    if (admission.phase === "entered" || admission.closed) return;
    admission.closed = true;
    rejectPreflight(error);
  };
  let finalContext = context;
  // Observe a procedência de cada veto, inclusive se o adaptador o repassar.
  const entryVetoes = new WeakSet<object>();
  const refuseEntry = (error: CapacityFailure): never => {
    entryVetoes.add(error);
    throw error;
  };
  const checkEntryCapacity = () => {
    const veto = capacityVeto(finalContext);
    if (veto !== undefined) refuseEntry(veto);
  };
  let stopWaiting: (() => void) | undefined;
  let forwardedAbort: ReturnType<typeof addAbortListener> | undefined;
  const stopPreflight = () => {
    stopWaiting?.();
    forwardedAbort?.[Symbol.dispose]();
    stopWaiting = undefined;
    forwardedAbort = undefined;
  };
  let completionFailure: CapacityCleanupFailure | undefined;
  let result: Outcome<string> | undefined;
  const reportUndeliveredFailure = () => {
    if (result === undefined || completionFailure === undefined) return;
    const failure = completionFailure;
    completionFailure = undefined;
    if (!("error" in result && result.error === failure)) process.emitWarning(failure.code);
  };
  const enter: EnterTool = async (execute, { signal, refusal }) => {
    if (admission.closed || admission.phase !== "waiting")
      refuseEntry(new CapacityFailure("CAPACITY_ENTRY_REFUSED"));
    admission.phase = "attempted";
    let refuse: (() => Promise<string>) | undefined;
    try {
      if (signal !== undefined && signal !== context.signal) {
        finalContext = mergeCapacity(context, undefined, { signal });
        forwardedAbort = addAbortListener(signal, () => {
          interrupt(cancelledCapacity());
        });
      }
      checkEntryCapacity();
      refuse = refusal();
      if (refuse === undefined && ticket !== undefined) {
        if (!repo.start(ticket)) refuseEntry(new CapacityFailure("CAPACITY_START_REFUSED"));
        admission.phase = "started";
        checkEntryCapacity();
      }
    } catch (error) {
      throw safe(error);
    }
    if (refuse !== undefined) return refuse();
    admission.phase = "entered";
    stopPreflight();
    observe?.({ phase: "entered" });
    if (ticket !== undefined) {
      // A execução vive independentemente da promessa de quem a chamou.
      return runActive(repo, ticket, execute, undefined, (work, confirmed, rejection) => {
        done(toolCompletion(work, confirmed));
        completionFailure = rejection;
        reportUndeliveredFailure();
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
    stopWaiting = watchPreflight(context, interrupt);
    const settleDispatch = async () => {
      let outcome: Outcome<string>;
      try {
        outcome = { value: await dispatch(enter) };
      } catch (error) {
        outcome = { error };
      }
      // O retorno ou a rejeição pode chegar antes do callback de um
      // prazo já vencido. A conferência não repete a autorização.
      let preflightFailure: CapacityFailure | undefined;
      if (!admission.closed && admission.phase !== "entered") {
        try {
          preflightFailure = capacityTimingVeto(finalContext);
        } catch (error) {
          preflightFailure = safe(error);
        }
      }
      if ("error" in outcome) {
        const { error } = outcome;
        const ownVeto = typeof error === "object" && error !== null && entryVetoes.has(error);
        if ((admission.closed || preflightFailure !== undefined) && !ownVeto) {
          process.emitWarning("CAPACITY_PREFLIGHT_FAILED");
        }
        throw preflightFailure ?? error;
      }
      if (preflightFailure !== undefined) throw preflightFailure;
      return outcome.value;
    };
    const running = admission.closed ? interrupted : settleDispatch();
    result = { value: await Promise.race([running, interrupted]) };
  } catch (error) {
    result = { error };
  }

  admission.closed = true;
  stopPreflight();
  reportUndeliveredFailure();
  if (admission.phase !== "entered") {
    if (ticket !== undefined) {
      const failure =
        admission.phase === "started"
          ? finish(repo, ticket, true)
          : cancelReservation(repo, ticket);
      if (failure) {
        done("uncertain");
        if ("error" in result && refusedTool(result.error) === "cancelled") {
          process.emitWarning(failure.code);
          throw result.error;
        }
        throw failure;
      }
    }
    done("error" in result ? refusedTool(result.error) : "denied");
  }
  if ("error" in result) throw result.error;
  return result.value;
}
