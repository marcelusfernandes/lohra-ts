import { randomUUID } from "node:crypto";

import { estimateCost, type CostEstimate } from "../pricing/index.js";
import { estimatePartialUsage, estimateRequestTokens } from "../context/token-estimate.js";
import { systemPromptText } from "../context/system-prompt.js";
import { chatFailureUsage } from "../transports/client.js";
import { emptyPartialStream, StreamAbortedError } from "../transports/index.js";
import type { NormalizedResponse, SystemBands, ToolCall, Usage } from "../transports/index.js";
import { runBounded } from "../tools/dispatch.js";
import { summarizeWithFallback } from "../agent/auxiliary.js";
import { addUsage } from "./usage.js";
import { createCancellationNoticeTracker } from "./cancellation-notice.js";
import { resolveTurnSession } from "./runtime-session.js";
import { openRouterTurn } from "./openrouter-trace.js";
import {
  attemptCompaction,
  buildSummaryRequest,
  compactionThreshold,
  resolveTurnContextWindow,
  DEFAULT_LOCK_RETRIES,
  DEFAULT_LOCK_RETRY_DELAY_MS,
  DEFAULT_LOCK_TTL_SECONDS,
  DEFAULT_MIN_KEEP_MESSAGES,
  TRANSCRIPT_WINDOW_FRACTION,
} from "./compaction.js";
import {
  ConversationCancelledError,
  ConversationError,
  ConversationTurnFailedError,
  ContextWindowExceededError,
  IncompleteToolCallError,
  MaxIterationsError,
  MessageInjectionError,
  UnexpectedToolCallError,
  ToolDispatchFailedError,
} from "./errors.js";
import type {
  CompactionSummary,
  ConversationRepository,
  ConversationRuntimeEvent,
  ConversationTurnResult,
  ExecutedToolCall,
  ModelRequest,
  ModelTransport,
  StoredSession,
  ToolDispatcher,
  TurnNoticesPort,
} from "./types.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// Read through a function so TS doesn't narrow across the preflight await.
function signalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/**
 * Issue #518 (M16-S3, ADR 0005): narrow, deliberately NOT "any failure while
 * aborted" (contra-assertion, `conversation-runtime.test.ts`). Recognizes
 * exactly the shapes an in-flight abort can throw: `StreamAbortedError`
 * (native path), a raw `AbortError` (fetcher path), or `.cause === signal.
 * reason` (defense in depth). `signalAborted` gates all three.
 */
function isAbortOf(error: unknown, signal: AbortSignal): boolean {
  if (!signalAborted(signal)) return false;
  if (error instanceof StreamAbortedError) return true;
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || error.cause === signal.reason;
}

/** Issue #520 (M16-S5, ADR 0005): the abort REASON `interruptSource`'s armed
 * hook passes to its own per-call `AbortController` — never thrown, never
 * surfaced to a caller; only ever read back through `call.signal.aborted`
 * below to tell a steer-driven interrupt apart from the outer `signal`'s
 * own external cancel (which keeps taking precedence, S3). */
class SteerInterrupt extends Error {
  override readonly name = "SteerInterrupt";
}

export interface ConversationRuntimeOptions {
  readonly repository: ConversationRepository;
  readonly transport: ModelTransport;
  readonly promptSnapshot: () => string | SystemBands;
  readonly toolDispatcher?: ToolDispatcher;
  readonly toolDefinitions?: readonly unknown[];
  /** Checked before admitting each queued operation. */
  readonly canDispatch?: () => boolean;
  /** Optional host check after a complete tool batch and before final commit. */
  readonly checkTurn?: (
    phase: "tools" | "final",
    calls: number,
    usage: Usage | null,
    tools: readonly ExecutedToolCall[],
  ) => void;
  readonly eventSink?: (event: ConversationRuntimeEvent) => void;
  readonly idSource: () => string;
  readonly clock: () => number;
  readonly maxIterations?: number;
  readonly maxTokens?: number | null;
  readonly pricingOverrides?: Parameters<typeof estimateCost>[1]["overrides"];
  /** Compaction uses default settings unless the caller supplies overrides (#252). */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly openRouterTrace?: boolean;
  readonly childTraceNode?: { readonly key: string; readonly reviewer: boolean };
  readonly langfuseEnvDir?: string;
  /** Overrides the default summarizer. Issue #587: chat.ts/dashboard.ts wire
   * an `AuxClient.summarizer()` here; a failure falls open to the default
   * via `summarizeWithFallback` (`src/agent/auxiliary.ts`). */
  readonly summarize?: (transcript: string) => Promise<string>;
  readonly compactionHolder?: string;
  readonly minKeepMessages?: number;
  readonly lockTtlSeconds?: number;
  readonly lockRetries?: number;
  readonly lockRetryDelayMs?: number;
  /** Issue #589: absent means byte-identical to every pre-#589 turn. */
  readonly notices?: TurnNoticesPort;
}

function immutableMessages(
  messages: readonly Readonly<Record<string, unknown>>[],
): readonly Readonly<Record<string, unknown>>[] {
  return structuredClone(messages);
}

function validToolCall(call: ToolCall): boolean {
  return call.name.length > 0 && call.arguments.length > 0;
}

function providerMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

// Uma chamada sem medição continua sendo uma lacuna mesmo quando a
// chamada seguinte informa os dois totais. Não invente um consumo zero.
function addMeasured(total: Usage | null, next: Usage | null, calls: number): Usage | null {
  const sum = addUsage(total, next);
  if (sum === null) return null;
  if ((total === null && calls > 1) || total?.incomplete || next === null || next.incomplete)
    return { ...sum, incomplete: true };
  return sum;
}

export class ConversationRuntime {
  private readonly maxIterations: number;
  private prompt: string | SystemBands | undefined;
  // Stable across retries against the same compression_locks row (#252).
  private readonly compactionHolder: string;
  private readonly minKeepMessages: number;
  private readonly lockTtlSeconds: number;
  private readonly lockRetries: number;
  private readonly lockRetryDelayMs: number;

  public constructor(private readonly options: ConversationRuntimeOptions) {
    this.maxIterations = Math.max(1, options.maxIterations ?? 128);
    this.compactionHolder = options.compactionHolder ?? randomUUID();
    this.minKeepMessages = Math.max(0, options.minKeepMessages ?? DEFAULT_MIN_KEEP_MESSAGES);
    this.lockTtlSeconds = Math.max(1, options.lockTtlSeconds ?? DEFAULT_LOCK_TTL_SECONDS);
    this.lockRetries = Math.max(1, options.lockRetries ?? DEFAULT_LOCK_RETRIES);
    this.lockRetryDelayMs = Math.max(0, options.lockRetryDelayMs ?? DEFAULT_LOCK_RETRY_DELAY_MS);
  }

  private promptSnapshot(): string | SystemBands {
    this.prompt ??= this.options.promptSnapshot();
    return this.prompt;
  }

  /**
   * Preflight compaction (issue #252): estimates what the next model call
   * would cost in tokens (history + this turn so far + system + tools) and,
   * if it would overflow the resolved context window, compacts the
   * *persisted* history under the session's `compression_locks` row.
   * Mutates `messages` in place (a turn-scoped working array) when it
   * compacts.
   *
   * Returns `null` when the estimate already fits (fast path) OR when
   * `repository` has no compaction capability at all (fail-open, issue #252
   * round 2 — emits `"compaction.unsupported"` first, then sends the
   * oversized request; `RequestRepository`, `src/server/service.ts`, is the
   * real caller this protects). Throws `ContextWindowExceededError` — the
   * latch — when `repository` DOES support compaction and: the turn already
   * compacted once and still doesn't fit; nothing was left to fold; or a
   * compaction just ran and the *new* estimate still doesn't fit. Never a
   * second compaction attempt within one turn.
   */
  private async preflightCompact(context: {
    readonly sessionId: string;
    readonly session: StoredSession;
    readonly provider: string;
    readonly model: string;
    readonly messages: Readonly<Record<string, unknown>>[];
    readonly historyBoundary: number;
    readonly compactedThisTurn: boolean;
    readonly summarize: (transcript: string) => Promise<string>;
    readonly emit: (
      type: ConversationRuntimeEvent["type"],
      code?: string,
      compaction?: ConversationRuntimeEvent["compaction"],
    ) => void;
  }): Promise<{ readonly newHistoryBoundary: number; readonly summary: CompactionSummary } | null> {
    const environment = this.options.environment ?? process.env;
    const tools = (this.options.toolDefinitions ?? []) as readonly Readonly<
      Record<string, unknown>
    >[];
    const resolution = resolveTurnContextWindow({
      provider: context.provider,
      model: context.model,
      environment,
    });
    const threshold = compactionThreshold({
      window: resolution.tokens,
      source: resolution.source,
      maxTokens: this.options.maxTokens ?? 0,
    });
    const estimateBefore = estimateRequestTokens({
      system: systemPromptText(context.session.systemPrompt),
      messages: context.messages,
      tools,
    }).tokens;
    if (estimateBefore <= threshold) return null;

    const repository = this.options.repository;
    if (
      repository.acquireCompressionLock === undefined ||
      repository.releaseCompressionLock === undefined ||
      repository.compactHistory === undefined
    ) {
      context.emit("compaction.unsupported", "COMPACTION_UNSUPPORTED");
      return null;
    }

    if (context.compactedThisTurn) {
      throw new ContextWindowExceededError(
        context.sessionId,
        estimateBefore,
        resolution.tokens,
        resolution.source,
        true,
      );
    }

    const outcome = await attemptCompaction({
      repository: this.options.repository,
      summarize: context.summarize,
      sessionId: context.sessionId,
      holder: this.compactionHolder,
      now: this.options.clock(),
      lockTtlSeconds: this.lockTtlSeconds,
      lockRetries: this.lockRetries,
      lockRetryDelayMs: this.lockRetryDelayMs,
      sleep,
      minKeepMessages: this.minKeepMessages,
      // Issue #587 item 1: the turn's REAL resolved window, not compaction.
      // ts's DEFAULT_TRANSCRIPT_TOKEN_BUDGET (inert under 200k windows).
      maxTranscriptTokens: Math.floor(resolution.tokens * TRANSCRIPT_WINDOW_FRACTION),
    });
    // Issue #587 item 3: transcriptTruncated's one consumer -- an
    // injectable event instead of compaction.ts's old console.warn (item 2).
    if (outcome.transcriptTruncated) context.emit("compaction.transcript_truncated");

    if (!outcome.compacted) {
      throw new ContextWindowExceededError(
        context.sessionId,
        estimateBefore,
        resolution.tokens,
        resolution.source,
        false,
      );
    }

    context.messages.splice(0, context.historyBoundary, ...outcome.history);
    const estimateAfter = estimateRequestTokens({
      system: systemPromptText(context.session.systemPrompt),
      messages: context.messages,
      tools,
    }).tokens;
    if (estimateAfter > threshold) {
      throw new ContextWindowExceededError(
        context.sessionId,
        estimateAfter,
        resolution.tokens,
        resolution.source,
        true,
      );
    }

    return {
      newHistoryBoundary: outcome.history.length,
      summary: {
        summarizedCount: outcome.summarizedCount,
        keptCount: outcome.keptCount,
        estimateBefore,
        estimateAfter,
      },
    };
  }

  public async runTurn(input: {
    readonly input: string;
    readonly provider: string;
    readonly model: string;
    readonly cwd: string;
    readonly temperature?: number | null;
    /** Child orchestration may override effort. The parent CLI leaves this unset. */
    readonly effort?: string | null;
    readonly toolChoice?: string | null;
    readonly sessionId?: string;
    /** Issue #518 (ADR 0005): checked cooperatively between iterations
     * (`signalAborted`, before each provider call is even issued) AND
     * consulted after a call already in flight rejects (`isAbortOf`, in the
     * `catch` around `transport.complete`) — an abort the transport itself
     * observed mid-stream now surfaces as `ConversationCancelledError` with
     * whatever partial usage it could estimate, not as a generic turn
     * failure. The default summarizer (compaction's own call,
     * `buildSummaryRequest` above) forwards this SAME signal, so a
     * compaction summary call in flight when the signal fires is abortable
     * too — its own rejection reaches this turn's `catch` the same way. */
    readonly signal?: AbortSignal;
    /** Fires with each text delta across every provider call of this turn
     * (intermediate iterations included, tool calls excluded — mirrors the
     * Python oracle's `on_delta`). Absent means non-streaming. */
    readonly onDelta?: (delta: string) => void;
    /** Drains zero or more messages to append at the top of every iteration
     * of this turn (the first included), before the next request is built —
     * an orchestration adapter's steer inbox is the intended caller. Absent
     * means no injection, and the turn behaves exactly as it did before this
     * option existed. A thrown error is wrapped in MessageInjectionError and
     * propagated (never swallowed, never left silent); no request is built for that iteration. */
    readonly drainMessages?: () => readonly Readonly<Record<string, unknown>>[];
    /** Per-call steering hook for orchestration, disarmed between provider requests. */
    readonly interruptSource?: { readonly arm: (abort: () => void) => () => void };
  }): Promise<ConversationTurnResult> {
    const { sessionId, session } = resolveTurnSession({
      repository: this.options.repository,
      sessionId: input.sessionId,
      idSource: this.options.idSource,
      promptSnapshot: () => this.promptSnapshot(),
      model: input.model,
      cwd: input.cwd,
    });
    const { trace, langfuse, inTool } = openRouterTurn(input.provider, sessionId, this.options);

    // Issue #589: claimed once, up front — never re-claimed mid-turn, so a
    // notice that arrives while THIS turn is still running is left for the
    // next one, same as any other pending notice this claim didn't reach.
    const notices = this.options.notices?.claim(sessionId) ?? null;
    const userContent =
      notices?.overlay == null ? input.input : `${input.input}\n\n${notices.overlay}`;
    const signal = input.signal ?? new AbortController().signal;
    const history = immutableMessages(this.options.repository.loadMessages(sessionId));
    const messages: Readonly<Record<string, unknown>>[] = [
      ...history,
      { role: "user", content: userContent },
    ];
    // Issue #608: raw `input.input`, not `userContent` — never persist an overlay.
    const turnMessages: Readonly<Record<string, unknown>>[] = [
      { role: "user", content: input.input },
    ];
    const executedToolCalls: ExecutedToolCall[] = [];
    const emit = (
      type: ConversationRuntimeEvent["type"],
      code?: string,
      compaction?: ConversationRuntimeEvent["compaction"],
    ): void => {
      this.options.eventSink?.(
        Object.freeze({
          type,
          sessionId,
          ...(code === undefined ? {} : { code }),
          ...(compaction === undefined ? {} : { compaction }),
        }),
      );
    };
    emit("turn.started");
    let apiCalls = 0;
    // Issue #520 (D3, M16-S5, ADR 0005): how many of THIS turn's own calls
    // were torn down by a steer-driven interrupt and absorbed with
    // `continue` — surfaced on the result only when > 0 (see
    // `ConversationTurnResult.partialCalls`'s own doc).
    let partialCalls = 0;
    let usageTotal: Usage | null = null;
    let reasoningTotal = "";
    let historyBoundary = history.length;
    let compactedThisTurn = false;
    let compactionSummary: CompactionSummary | null = null;
    // Default summarizer: this runtime's own transport/model (counted as
    // real spend, same as any other provider call). Issue #587: also the
    // fallback an injected `options.summarize` (an AuxClient's) falls open
    // to on failure -- "compaction.aux_fallback" names the cause.
    const defaultSummarize = async (transcript: string): Promise<string> => {
      const summaryResponse = await this.options.transport.complete({
        ...buildSummaryRequest({ transcript, model: input.model, signal }),
        ...trace("summary"),
      });
      apiCalls += 1;
      usageTotal = addMeasured(usageTotal, summaryResponse.usage, apiCalls);
      if (langfuse && summaryResponse.finishReason === "length") await langfuse.lengthWarning();
      return (summaryResponse.content ?? "").trim();
    };
    const onAuxFallback = (error: unknown): void => {
      emit("compaction.aux_fallback", error instanceof Error ? error.name : "UNKNOWN_CAUSE");
    };
    const summarize =
      this.options.summarize === undefined
        ? defaultSummarize
        : summarizeWithFallback(this.options.summarize, defaultSummarize, onAuxFallback);
    const checkCancellation = () => {
      if (signalAborted(signal))
        throw new ConversationCancelledError(sessionId, signal.reason, {
          apiCalls,
          toolCalls: executedToolCalls,
          measuredUsage: usageTotal,
          partialCalls,
        });
    };
    const totalCost = () =>
      estimateCost(usageTotal, {
        provider: input.provider,
        model: input.model,
        ...(this.options.pricingOverrides === undefined
          ? {}
          : { overrides: this.options.pricingOverrides }),
      });
    const cancellation = createCancellationNoticeTracker(input.input, signal);
    try {
      for (let iteration = 1; iteration <= this.maxIterations; iteration += 1) {
        checkCancellation();
        if (input.drainMessages !== undefined) {
          let injected: readonly Readonly<Record<string, unknown>>[];
          try {
            injected = input.drainMessages();
          } catch (error) {
            throw new MessageInjectionError(sessionId, error);
          }
          for (const injectedMessage of injected) {
            messages.push(injectedMessage);
            turnMessages.push(injectedMessage);
          }
        }
        const compaction = await this.preflightCompact({
          sessionId,
          session,
          provider: input.provider,
          model: input.model,
          messages,
          historyBoundary,
          compactedThisTurn,
          summarize,
          emit,
        });
        if (compaction !== null) {
          historyBoundary = compaction.newHistoryBoundary;
          compactedThisTurn = true;
          compactionSummary = compaction.summary;
          emit("session.compacted", undefined, compaction.summary);
        }
        // Compaction can run a provider call. Recheck before issuing another.
        checkCancellation();
        // Steering interrupts one request only. The outer signal covers the turn.
        const call = new AbortController();
        const disarm = input.interruptSource?.arm(() => {
          call.abort(new SteerInterrupt());
        });
        const request: ModelRequest = {
          ...trace(iteration),
          system: session.systemPrompt,
          messages: immutableMessages(messages),
          model: input.model,
          temperature: input.temperature ?? null,
          effort: input.effort ?? null,
          // #578: forced only on iteration 1 — still callable, never forced, after.
          toolChoice: iteration === 1 ? (input.toolChoice ?? null) : null,
          maxTokens: this.options.maxTokens ?? null,
          tools: immutableMessages(
            (this.options.toolDefinitions ?? []) as readonly Readonly<Record<string, unknown>>[],
          ),
          signal: AbortSignal.any([signal, call.signal]),
          ...(input.onDelta ? { onText: input.onDelta } : {}),
        };
        emit("model.request.started");
        let response: NormalizedResponse;
        try {
          response = await this.options.transport.complete(request);
        } catch (error) {
          // The outer `signal` (external cancel/shutdown, S3) always takes
          // precedence over a same-race `call` controller fire — never
          // reclassified into `continue` below (contra-assertion,
          // tests/conversation-runtime-injection.test.ts).
          if (isAbortOf(error, signal)) {
            const abortedCallUsage =
              error instanceof StreamAbortedError
                ? estimatePartialUsage(error.partial, {
                    system: systemPromptText(request.system),
                    messages: request.messages,
                    tools: request.tools,
                  })
                : null;
            // Issue #568 (r2, veredito da PR #573): `partialUsage` stays
            // ONLY this call's own estimate (contract in `errors.ts`) —
            // any earlier real or steer-absorbed spend this turn already
            // made (`addUsage`, incl. a preflight summarize call) sits in
            // `usageTotal`, which rides along SEPARATELY as `measuredUsage`,
            // never merged into `partialUsage` itself.
            throw new ConversationCancelledError(sessionId, signal.reason, {
              partialUsage: abortedCallUsage,
              measuredUsage: usageTotal,
              toolCalls: executedToolCalls,
              apiCalls: apiCalls + 1,
              partialCalls,
            });
          }
          // Issue #520 (D2/D3): the outer `signal` never fired, but THIS
          // call's own controller did — a steer-driven interrupt tore this
          // call down mid-flight. Counted as spent (apiCalls, estimated
          // usage), never as a free retry — the turn absorbs it with
          // `continue`, discarding the partial response entirely (nothing
          // pushed to `messages`/`turnMessages`) and lets the NEXT
          // iteration's `drainMessages` inject whatever prompted the steer
          // in the first place.
          if (signalAborted(call.signal) && !signalAborted(signal)) {
            const partial =
              error instanceof StreamAbortedError ? error.partial : emptyPartialStream;
            apiCalls += 1;
            usageTotal = addUsage(
              usageTotal,
              estimatePartialUsage(partial, {
                system: systemPromptText(request.system),
                messages: request.messages,
                tools: request.tools,
              }),
            );
            partialCalls += 1;
            // Issue #569 (item 4): the torn-down call's own error is never
            // logged anywhere else on this path (the `catch` absorbs it and
            // moves on) — its constructor name rides along as `code` so an
            // `eventSink` that logs structurally still learns WHAT tore the
            // call down, not just that something did (fail-closed: never a
            // silent drop).
            emit(
              "model.request.interrupted",
              error instanceof Error ? error.name : "UNKNOWN_CAUSE",
            );
            continue;
          }
          const failedUsage = chatFailureUsage(error);
          if (failedUsage !== undefined) {
            usageTotal = addMeasured(usageTotal, failedUsage, apiCalls + 1);
            if (usageTotal !== null)
              this.options.repository.commitUsage({
                sessionId,
                usage: usageTotal,
                cost: totalCost(),
                apiCalls: apiCalls + 1,
              });
          }
          throw new ConversationTurnFailedError(sessionId, providerMessage(error), error, {
            apiCalls: apiCalls + 1,
            usageTotal,
            partialCalls,
            toolCalls: executedToolCalls,
          });
        } finally {
          disarm?.();
        }
        apiCalls += 1;
        usageTotal = addMeasured(usageTotal, response.usage, apiCalls);
        if (response.reasoning !== null) reasoningTotal += response.reasoning;
        emit("model.request.completed");
        if (langfuse && response.finishReason === "length") await langfuse.lengthWarning();
        // A transport can resolve successfully after its signal was aborted.
        // Count its reported usage, but neither dispatch nor commit the response.
        checkCancellation();

        if (response.finishReason === "pause") {
          const assistantPauseMessage = {
            role: "assistant",
            content: response.content ?? "",
            finish_reason: response.finishReason,
            ...(response.reasoning === null ? {} : { reasoning: response.reasoning }),
            ...(response.providerData === null
              ? {}
              : { provider_data: structuredClone(response.providerData) }),
          } as const;
          messages.push(assistantPauseMessage);
          turnMessages.push(assistantPauseMessage);
          if (iteration >= this.maxIterations) {
            const cost = totalCost();
            if (usageTotal !== null)
              this.options.repository.commitUsage({ sessionId, usage: usageTotal, cost, apiCalls });
            throw new MaxIterationsError(
              sessionId,
              this.maxIterations,
              usageTotal,
              cost,
              this.options.repository.summary(sessionId),
              executedToolCalls,
              response.usage,
              "pause",
              partialCalls,
            );
          }
          continue;
        }

        if (response.finishReason === "tool_calls" || response.toolCalls.length > 0) {
          if (
            response.toolCalls.length === 0 ||
            response.toolCalls.some((call) => !validToolCall(call))
          ) {
            const cost = totalCost();
            if (usageTotal !== null)
              this.options.repository.commitUsage({ sessionId, usage: usageTotal, cost, apiCalls });
            throw new IncompleteToolCallError(
              sessionId,
              response.usage,
              cost,
              usageTotal === null ? null : this.options.repository.summary(sessionId),
              usageTotal,
              [...executedToolCalls],
              apiCalls,
            );
          }
          const toolDispatcher = this.options.toolDispatcher;
          if (toolDispatcher === undefined) throw new UnexpectedToolCallError(sessionId);
          const assistantToolMessage = {
            role: "assistant",
            content: response.content,
            finish_reason: response.finishReason,
            tool_calls: response.toolCalls.map((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: call.arguments },
            })),
            ...(response.reasoning === null ? {} : { reasoning: response.reasoning }),
            ...(response.providerData === null
              ? {}
              : { provider_data: structuredClone(response.providerData) }),
          } as const;
          messages.push(assistantToolMessage);
          turnMessages.push({ ...assistantToolMessage, content: response.content ?? "" });
          let veto: ConversationError | undefined;
          const toolMessages = await runBounded(response.toolCalls, 8, async (call) => {
            if (signalAborted(signal) || veto || this.options.canDispatch?.() === false)
              return undefined;
            const dispatch = () =>
              cancellation.dispatch(call.name, () => inTool(() => toolDispatcher.dispatch(call)));
            try {
              return await (langfuse && call.name.startsWith("mcp_")
                ? langfuse.tool(signal, dispatch)
                : dispatch());
            } catch (error) {
              if (!this.options.canDispatch || !(error instanceof ConversationError)) throw error;
              // Stop admitting work. Await already admitted siblings so their
              // real results can still be reported in the original order.
              veto ??= error;
              return undefined;
            }
          });
          for (let index = 0; index < response.toolCalls.length; index += 1) {
            const call = response.toolCalls[index];
            const toolMessage = toolMessages[index];
            if (call === undefined || toolMessage === undefined) continue;
            messages.push(toolMessage);
            turnMessages.push(toolMessage);
            executedToolCalls.push({
              id: call.id,
              name: call.name,
              arguments: call.arguments,
              result: typeof toolMessage.content === "string" ? toolMessage.content : "",
            });
          }
          checkCancellation();
          if (veto)
            throw new ToolDispatchFailedError(veto, sessionId, apiCalls, usageTotal, [
              ...executedToolCalls,
            ]);
          this.options.checkTurn?.("tools", apiCalls, usageTotal, executedToolCalls);
          if (iteration >= this.maxIterations) {
            const cost = totalCost();
            if (usageTotal !== null) {
              this.options.repository.commitUsage({
                sessionId,
                usage: usageTotal,
                cost,
                apiCalls,
              });
            }
            throw new MaxIterationsError(
              sessionId,
              this.maxIterations,
              usageTotal,
              cost,
              this.options.repository.summary(sessionId),
              executedToolCalls,
              response.usage,
              "tool_calls",
              partialCalls,
            );
          }
          continue;
        }

        const cost: CostEstimate | null = totalCost();
        const finalAssistant = {
          role: "assistant",
          content: response.content ?? "",
          finish_reason: response.finishReason,
          ...(response.reasoning === null ? {} : { reasoning: response.reasoning }),
          ...(response.providerData === null
            ? {}
            : { provider_data: structuredClone(response.providerData) }),
        } as const;
        turnMessages.push(finalAssistant);
        if (response.finishReason !== "length")
          this.options.checkTurn?.("final", apiCalls, usageTotal, executedToolCalls);
        checkCancellation();
        this.options.repository.commitTurn({
          sessionId,
          user: { role: "user", content: input.input },
          assistant: finalAssistant,
          messages: turnMessages,
          usage: usageTotal,
          cost,
          apiCalls,
        });
        // Issue #589 AC3: only ever reached after the commit above lands —
        // any throw earlier this turn skips straight to the outer `catch`
        // below, which never acks, so a claimed-but-unacked notice reappears
        // on the next claim exactly as if this turn had never run.
        if (notices !== null) this.options.notices?.ack(notices.token);
        emit("turn.completed");
        return {
          sessionId,
          input: input.input,
          model: input.model,
          temperature: input.temperature ?? null,
          response: {
            ...response,
            reasoning: reasoningTotal || null,
          },
          toolCalls: executedToolCalls,
          usageTotal,
          cost,
          apiCalls,
          sessionSummary: usageTotal === null ? null : this.options.repository.summary(sessionId),
          compaction: compactionSummary,
          ...(partialCalls > 0 ? { partialCalls } : {}),
        };
      }
      // #569. O steer consumiu a última iteração. Registre inclusive a
      // estimativa da chamada interrompida antes de sinalizar o limite.
      const interruptedCost = totalCost();
      if (usageTotal !== null) {
        this.options.repository.commitUsage({
          sessionId,
          usage: usageTotal,
          cost: interruptedCost,
          apiCalls,
        });
      }
      throw new MaxIterationsError(
        sessionId,
        this.maxIterations,
        usageTotal,
        interruptedCost,
        this.options.repository.summary(sessionId),
        executedToolCalls,
        null,
        "interrupted",
        partialCalls,
      );
    } catch (error) {
      const code = error instanceof ConversationError ? error.code : "TURN_FAILED";
      emit("turn.failed", code);
      // Issue #589 AC4: the dead turn publishes its own notice — the NEXT
      // turn's own claim (this session's `session:<id>` scope) is what
      // surfaces it, since this one never reaches the ack above.
      this.options.notices?.publishFailure(
        sessionId,
        code,
        error,
        error instanceof ConversationCancelledError ? cancellation.context() : undefined,
      );
      throw error;
    } finally {
      cancellation.dispose();
      if (langfuse) await langfuse.close();
      await this.options.transport.close();
    }
  }
}
