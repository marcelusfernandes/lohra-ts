export class ConversationError extends Error {
  public constructor(
    public readonly code: string,
    message: string,
    options: {
      readonly cause?: unknown;
      readonly sessionId?: string;
      readonly apiCalls?: number;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.sessionId = options.sessionId;
    this.apiCalls = options.apiCalls ?? 0;
  }

  public readonly sessionId: string | undefined;
  public readonly apiCalls: number;
}

type RejectedUsage = Pick<TurnCommit, "sessionId" | "usage" | "cost" | "apiCalls">;

// A recusa acontece antes da escrita. Só a medição sai do turno rejeitado.
export class RejectedCommit extends ConversationError {
  readonly measured: UsageCommit | null;

  constructor({ sessionId, usage, cost, apiCalls }: RejectedUsage, code: string, message = code) {
    super(code, message, { sessionId, apiCalls });
    this.measured = usage && { sessionId, usage, cost, apiCalls };
  }
}

export class UnexpectedToolCallError extends RejectedCommit {
  override readonly name = "UnexpectedToolCallError";
  public constructor(commit: RejectedUsage) {
    const usage = commit.usage?.incomplete
      ? { ...commit.usage, [reportIncompleteUsage]: true }
      : commit.usage;
    super(
      { ...commit, usage },
      "UNEXPECTED_TOOL_CALL",
      "provider returned tool_calls while tools are disabled",
    );
  }
}

export class IncompleteToolCallError extends ConversationError {
  override readonly name = "IncompleteToolCallError";
  public constructor(
    sessionId: string,
    public readonly usage: Usage | null,
    public readonly cost: CostEstimate | null,
    public readonly sessionSummary: SessionSummary | null,
    public readonly usageTotal: Usage | null = usage,
    public readonly toolCalls: readonly ExecutedToolCall[] = [],
    apiCalls = 1,
  ) {
    super("INCOMPLETE_TOOL_CALL", "provider returned incomplete tool_calls", {
      sessionId,
      apiCalls,
    });
  }
}

/** A dispatcher veto keeps the original fault code and the work already
 * returned, including successful siblings from the same batch. */
export class ToolDispatchFailedError extends ConversationError {
  public constructor(
    cause: ConversationError,
    sessionId: string,
    apiCalls: number,
    public readonly usageTotal: Usage | null,
    public readonly toolCalls: readonly ExecutedToolCall[],
  ) {
    super(cause.code, cause.message, { sessionId, apiCalls, cause });
  }
}

export class MaxIterationsError extends ConversationError {
  override readonly name = "MaxIterationsError";
  public constructor(
    sessionId: string,
    limit: number,
    public readonly usage: Usage | null = null,
    public readonly cost: CostEstimate | null = null,
    public readonly sessionSummary: SessionSummary | null = null,
    public readonly toolCalls: readonly {
      readonly id: string | null;
      readonly name: string;
      readonly arguments: string;
      readonly result: string;
    }[] = [],
    public readonly lastUsage: Usage | null = null,
    public readonly stopReason: string = "tool_calls",
    /** Issue #594 (achado 1, residual de M21): mirrors `ConversationTurnResult
     * .partialCalls` (this same field's doc, `types.ts`) — how many of THIS
     * turn's own calls were torn down by a steer-driven interrupt and
     * absorbed with `continue` before the cap was hit, regardless of which
     * iteration's `stopReason` finally threw. `usage` above already includes
     * every one of those calls' own ESTIMATED spend (`estimatePartialUsage`,
     * folded in per-call by `runtime.ts` before this ever throws); `0` means
     * every call this turn actually made completed for real (a genuine
     * cap-hit after real, completed iterations, `child-runner.ts`'s own
     * consumer). Deriving `partial`/`usageUncertain` from THIS field instead
     * of `stopReason === "interrupted"` alone fixes a false negative: a
     * steer absorbed on an EARLIER iteration whose cap is hit by a LATER,
     * normally-completed one (`stopReason: "pause"`/`"tool_calls"`) used to
     * report a silently "fully measured" usage that in fact still carried an
     * estimate. */
    public readonly partialCalls: number = 0,
    apiCalls = limit,
  ) {
    super("MAX_ITERATIONS", `max_iterations (${String(limit)}) reached without a final response`, {
      sessionId,
      apiCalls,
    });
  }
}

export class ConversationCancelledError extends ConversationError {
  override readonly name = "ConversationCancelledError";
  /** Um veto local simultâneo ainda permite registrar as medições anteriores. */
  declare readonly veto?: ContinuationDenied;
  /** Issue #518 (M16-S3, ADR 0005): non-null only when the loop's own
   * `isAbortOf` (`runtime.ts`) recognized a genuine in-flight stream abort
   * (`StreamAbortedError`) — estimated from whatever partial text/usage the
   * transport had already shown for itself (`estimatePartialUsage`,
   * `context/token-estimate.ts`), never a real measurement. `null` for a
   * pre-issuance cancellation (the call was never made) and for an abort
   * that consumed the signal without going through `StreamAbortedError`
   * (no partial to estimate from). Issue #568 (r2, veredito da PR #573):
   * kept to EXACTLY this one call's own estimate, deliberately never
   * combined with `measuredUsage` below — `child-runner.ts` derives
   * `partial`/`partial_leaves` from `partialUsage !== null` alone
   * (`core.ts`/`workflow/runtime.ts`/`builtin-definitions.ts`: a leaf only
   * counts as partial when its usage includes an ESTIMATED portion), so
   * merging real measurement in here would silently mark a leaf partial
   * with zero tokens ever estimated. */
  public readonly partialUsage: Usage | null;
  /** Only admitted tools that returned a result before the turn stopped. */
  public readonly toolCalls: readonly ExecutedToolCall[];
  /** Includes completed responses even when a transport resolved despite
   * cancellation. An aborted stream's estimate stays in partialUsage.
   * Earlier compactions and absorbed steer estimates remain in the total. */
  public readonly measuredUsage: Usage | null;
  /** Earlier steer interruptions only, as for MaxIterationsError (#650). */
  public readonly partialCalls: number;
  public constructor(
    sessionId: string,
    cause?: unknown,
    options: {
      readonly veto?: ContinuationDenied;
      readonly partialUsage?: Usage | null;
      readonly toolCalls?: readonly ExecutedToolCall[];
      readonly measuredUsage?: Usage | null;
      readonly apiCalls?: number;
      readonly partialCalls?: number;
    } = {},
  ) {
    super("CONVERSATION_CANCELLED", "conversation cancelled", {
      sessionId,
      cause,
      apiCalls: options.apiCalls ?? 0,
    });
    if (options.veto) this.veto = options.veto;
    this.partialUsage = options.partialUsage ?? null;
    this.toolCalls = options.toolCalls?.slice() ?? [];
    this.measuredUsage = options.measuredUsage ?? null;
    this.partialCalls = options.partialCalls ?? 0;
  }
}

// Só a guarda local conhece o veto. Uma falha externa pode repetir o
// código no texto ou ter uma causa Proxy. Compare por identidade.
export class ContinuationDenied extends Error {
  private static readonly vetoes = new WeakSet<object>();

  constructor(
    code: string,
    readonly submitted: boolean,
  ) {
    super(code);
    ContinuationDenied.vetoes.add(this);
  }

  static is(value: unknown): value is ContinuationDenied {
    return typeof value === "object" && value !== null && ContinuationDenied.vetoes.has(value);
  }
}

interface CallProgress {
  readonly apiCalls: number;
  readonly chatSubmitted?: boolean;
  readonly partialCalls?: number;
  readonly usageTotal: Usage | null;
  readonly toolCalls: readonly ExecutedToolCall[];
}

export class ConversationTurnFailedError extends ConversationError {
  override readonly name = "ConversationTurnFailedError";
  /** Ausente nas demais rotas. Um veto antes da tentativa mantém o uso anterior. */
  declare readonly chatSubmitted?: boolean;
  /** Estimativas já incluídas no total após interrupções por steer (ADR 0005). */
  public readonly partialCalls: number;
  public readonly usageTotal: Usage | null;
  public readonly toolCalls: readonly ExecutedToolCall[];
  public constructor(sessionId: string, message: string, cause: unknown, progress?: CallProgress) {
    super(ContinuationDenied.is(cause) ? cause.message : "MODEL_CALL_FAILED", message, {
      sessionId,
      apiCalls: progress?.apiCalls ?? 1,
      cause,
    });
    if (progress?.chatSubmitted !== undefined) this.chatSubmitted = progress.chatSubmitted;
    this.usageTotal = progress?.usageTotal ?? null;
    this.partialCalls = progress?.partialCalls ?? 0;
    this.toolCalls = progress?.toolCalls.slice() ?? [];
  }
}

export class MessageInjectionError extends ConversationError {
  override readonly name = "MessageInjectionError";
  public constructor(sessionId: string, cause: unknown) {
    super("MESSAGE_INJECTION_FAILED", "drainMessages threw before the request was built", {
      sessionId,
      cause,
    });
  }
}

// Compaction preflight (issue #252, epic #230). The latch: a turn attempts
// compaction at most once. `afterCompaction === true` means the estimate
// still exceeds the window right after a compaction just ran (compaction
// was futile) OR a second overflow was detected later in the same turn
// (the latch refuses to compact again) -- either way, no second attempt.
export class ContextWindowExceededError extends ConversationError {
  override readonly name = "ContextWindowExceededError";
  public constructor(
    sessionId: string,
    public readonly estimatedTokens: number,
    public readonly windowTokens: number,
    public readonly windowSource: string,
    public readonly afterCompaction: boolean,
  ) {
    super(
      "CONTEXT_WINDOW_EXCEEDED",
      `estimated ${String(estimatedTokens)} tokens ${afterCompaction ? "still " : ""}exceed the ${String(windowTokens)}-token window (source: ${windowSource})`,
      { sessionId },
    );
  }
}

export class CompressionLockBusyError extends ConversationError {
  override readonly name = "CompressionLockBusyError";
  public constructor(sessionId: string) {
    super("COMPRESSION_LOCK_BUSY", "compression lock held by another process", { sessionId });
  }
}

// SessionRepository.compactHistory (src/state/session-repository.ts) checks
// the lock inside its own write transaction and throws a raw
// `Error("COMPRESSION_LOCK_NOT_HELD:...")` when `holder` doesn't hold it
// anymore -- a real TOCTOU window: attemptCompaction's own acquire and this
// use are a few lines apart, never atomic with each other, so the lock can
// legitimately expire or move to another process in between. Distinct from
// CompressionLockBusyError (never acquired the lock at all, after bounded
// retries): this is losing a lock already held. attemptCompaction
// (src/conversation/compaction.ts) wraps the raw throw into this so it
// carries a real `code` instead of falling through runTurn's `error
// instanceof ConversationError ? error.code : "TURN_FAILED"` as a generic
// failure (issue #287).
export class CompressionLockNotHeldError extends ConversationError {
  override readonly name = "CompressionLockNotHeldError";
  public constructor(sessionId: string, cause: unknown) {
    super("COMPRESSION_LOCK_NOT_HELD", "compression lock not held by this holder", {
      sessionId,
      cause,
    });
  }
}

export class CompactionFailedError extends ConversationError {
  override readonly name = "CompactionFailedError";
  declare readonly chatSubmitted?: boolean;
  declare readonly usageTotal?: Usage | null;
  declare readonly partialCalls?: number;
  public constructor(sessionId: string, cause: unknown, progress?: CallProgress) {
    super("COMPACTION_FAILED", "summarizing the history for compaction failed", {
      sessionId,
      cause,
      apiCalls: progress?.apiCalls ?? 0,
    });
    if (progress?.chatSubmitted !== undefined) {
      this.chatSubmitted = progress.chatSubmitted;
      this.usageTotal = progress.usageTotal;
      this.partialCalls = progress.partialCalls ?? 0;
    }
  }
}

export class CompactionUnsupportedError extends ConversationError {
  override readonly name = "CompactionUnsupportedError";
  public constructor(sessionId: string) {
    super("COMPACTION_UNSUPPORTED", "this repository does not support compaction", { sessionId });
  }
}
import type { CostEstimate } from "../pricing/index.js";
import type { Usage } from "../transports/index.js";
import { reportIncompleteUsage } from "./usage.js";
import type { ExecutedToolCall, SessionSummary, TurnCommit, UsageCommit } from "./types.js";
