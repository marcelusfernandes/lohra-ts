import { randomUUID } from "node:crypto";

import { estimateCost, type CostEstimate } from "../pricing/index.js";
import { estimateRequestTokens } from "../context/token-estimate.js";
import { systemPromptText } from "../context/system-prompt.js";
import type { NormalizedResponse, SystemBands, ToolCall, Usage } from "../transports/index.js";
import { runBounded } from "../tools/dispatch.js";
import { summarizeWithFallback } from "../agent/auxiliary.js";
import { observedFailure } from "../watch/call-failure.js";
import { isAbortOf, signalAborted, SteerInterrupt } from "./interrupt-events.js";
import { estimateInterruptedUsage } from "./interruption-usage.js";
import { turnActivity, type ConversationActivity } from "./turn-activity.js";
import { addUsage } from "./usage.js";
import { isInterruptedResponse, responseInterruption } from "./response-interruption.js";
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
  CompactionFailedError,
  ContinuationDenied,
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
import { trackChatAttempt, type ChatAttempt } from "./types.js";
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

export interface ConversationRuntimeOptions {
  readonly repository: ConversationRepository;
  readonly transport: ModelTransport;
  readonly promptSnapshot: () => string | SystemBands;
  readonly toolDispatcher?: ToolDispatcher;
  readonly toolDefinitions?: readonly unknown[];
  /** Checked before admitting each queued operation. */
  readonly canDispatch?: () => boolean;
  /** Local veto before the next logical call. Only completed work is charged. */
  readonly beforeRequest?: (
    calls: number,
    usage: Usage | null,
    tools: readonly ExecutedToolCall[],
  ) => void;
  /** Optional host check after a complete tool batch and before final commit. */
  readonly checkTurn?: (
    phase: "tools" | "final",
    calls: number,
    usage: Usage | null,
    tools: readonly ExecutedToolCall[],
  ) => void;
  readonly activity?: ConversationActivity;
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
  /** #587. Em caso de falha, o próprio provedor faz o resumo. */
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

  /** #252. Compacta o histórico persistido sob trava e atualiza as mensagens deste turno.
   * Sem suporte, emite compaction.unsupported e segue. Com suporte, o limite é uma
   * compactação por turno e a falta de espaço restante interrompe o envio. */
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
    /** ADR 0005. Cancela chamadas, inclusive o resumo, preservando a estimativa em voo. */
    readonly signal?: AbortSignal;
    /** Deltas de texto de todas as iterações, exceto chamadas de ferramenta. */
    readonly onDelta?: (delta: string) => void;
    /** Falhas ao injetar mensagens interrompem o turno antes do próximo pedido. */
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
    const activity = turnActivity(this.options.activity);
    const { trace, langfuse, inTool } = openRouterTurn(input.provider, sessionId, this.options);

    // #589. Avisos recebidos durante o turno ficam para o próximo.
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
    // #520. Chamadas interrompidas por orientação com consumo estimado.
    let partialCalls = 0;
    let interruptedBeforeSubmission = false;
    let usageTotal: Usage | null = null;
    let reasoningTotal = "";
    let historyBoundary = history.length;
    let compactedThisTurn = false;
    let compactionSummary: CompactionSummary | null = null;
    // Só a medição e os efeitos anteriores podem sair de um lote recusado.
    const checkResponse = (response: NormalizedResponse) => {
      const error = responseInterruption(
        sessionId,
        response,
        apiCalls,
        usageTotal,
        executedToolCalls,
      );
      if (!error) return;
      activity?.decline(response.toolCalls.length, signal, "refused");
      throw error;
    };
    // #587. Resumo no próprio provedor, inclusive quando o auxiliar falha.
    let rejectedSummary: ChatAttempt | undefined;
    const defaultSummarize = async (transcript: string): Promise<string> => {
      const request = {
        ...buildSummaryRequest({ transcript, model: input.model, signal }),
        ...trace("summary"),
      };
      const attempt = trackChatAttempt(request);
      const summary = activity?.provider(signal);
      let summaryResponse: NormalizedResponse;
      try {
        const pending = this.options.transport.complete(request);
        summary?.waiting();
        summaryResponse = await pending;
        summary?.finish("completed");
      } catch (error) {
        if (attempt.submitted !== undefined) rejectedSummary = attempt;
        summary?.finish(summary.failure(error));
        throw error;
      }
      apiCalls += 1;
      usageTotal = addMeasured(usageTotal, summaryResponse.usage, apiCalls);
      if (langfuse && summaryResponse.finishReason === "length") await langfuse.lengthWarning();
      checkResponse(summaryResponse);
      return (summaryResponse.content ?? "").trim();
    };
    const onAuxFallback = (error: unknown): void => {
      if (ContinuationDenied.is(error)) throw error;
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
    const failedCall = (cause: unknown, attempt?: ChatAttempt, summary = false) => {
      // Só a guarda local prova que não houve envio. O veto após 503
      // preserva a tentativa anterior sem cobrar o reenvio impedido.
      const veto = ContinuationDenied.is(cause) ? cause : null;
      const chatSubmitted = attempt?.submitted;
      const progress = {
        apiCalls: (veto?.submitted ?? chatSubmitted) === false ? apiCalls : apiCalls + 1,
        partialCalls,
        toolCalls: executedToolCalls,
      };
      if (veto && signalAborted(signal))
        return new ConversationCancelledError(sessionId, signal.reason, {
          ...progress,
          measuredUsage: usageTotal,
          veto,
        });
      if (!veto && attempt?.submitted !== undefined) {
        if (chatSubmitted)
          usageTotal = addMeasured(usageTotal, attempt.failureUsage, progress.apiCalls);
        // HTTP definitivo segue a política separada de #1323.
        if (usageTotal !== null && !attempt.httpFailure)
          this.options.repository.commitUsage({
            sessionId,
            usage: usageTotal,
            cost: totalCost(),
            apiCalls: progress.apiCalls,
          });
      }
      const report = {
        ...progress,
        ...(chatSubmitted === undefined ? {} : { chatSubmitted }),
        usageTotal,
      };
      if (summary && !veto) return new CompactionFailedError(sessionId, cause, report);
      const message = cause instanceof Error ? cause.message : String(cause);
      return new ConversationTurnFailedError(sessionId, message, cause, report);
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
        this.options.beforeRequest?.(apiCalls, usageTotal, executedToolCalls);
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
        const attempt = trackChatAttempt(request);
        emit("model.request.started");
        let response: NormalizedResponse;
        const provider = activity?.provider(request.signal);
        let outcome: "completed" | "cancelled" | "failed" = "failed";
        try {
          const pending = this.options.transport.complete(request);
          provider?.waiting();
          response = await pending;
          outcome = "completed";
        } catch (error) {
          // O desfecho observado usa o sinal da chamada e não decide o fim do turno.
          if (provider) outcome = provider.failure(error);
          // Um veto do host pode chegar depois de entrar no adaptador HTTP.
          const submitted = ContinuationDenied.is(error) ? error.submitted : attempt.submitted;
          const mayHaveSubmitted = submitted !== false;
          // #520. O cancelamento externo tem precedência sobre a orientação.
          if (isAbortOf(error, signal)) {
            if (!mayHaveSubmitted && usageTotal !== null)
              this.options.repository.commitUsage({
                sessionId,
                usage: usageTotal,
                cost: totalCost(),
                apiCalls,
              });
            throw new ConversationCancelledError(sessionId, signal.reason, {
              partialUsage: mayHaveSubmitted
                ? estimateInterruptedUsage(error, request, "cancel")
                : null,
              measuredUsage: usageTotal,
              toolCalls: executedToolCalls,
              apiCalls: mayHaveSubmitted ? apiCalls + 1 : apiCalls,
              partialCalls,
            });
          }
          // Leia a orientação na próxima iteração, dentro do mesmo limite.
          if (signalAborted(call.signal) && !signalAborted(signal)) {
            if (mayHaveSubmitted) {
              apiCalls += 1;
              usageTotal = addUsage(usageTotal, estimateInterruptedUsage(error, request, "steer"));
              partialCalls += 1;
            } else interruptedBeforeSubmission = true;
            // #569. Este é o único registro da causa da interrupção absorvida.
            emit(
              "model.request.interrupted",
              error instanceof Error ? error.name : "UNKNOWN_CAUSE",
            );
            continue;
          }
          throw failedCall(error, attempt);
        } finally {
          provider?.finish(outcome);
          disarm?.();
        }
        apiCalls += 1;
        usageTotal = addMeasured(usageTotal, response.usage, apiCalls);
        emit("model.request.completed");
        if (langfuse && response.finishReason === "length") await langfuse.lengthWarning();
        // A transport can resolve successfully after its signal was aborted.
        // Count its reported usage, but neither dispatch nor commit the response.
        checkCancellation();

        checkResponse(response);
        if (response.reasoning !== null) reasoningTotal += response.reasoning;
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
              interruptedBeforeSubmission ? apiCalls : undefined,
            );
          }
          continue;
        }

        if (response.finishReason === "tool_calls" || response.toolCalls.length > 0) {
          if (
            response.toolCalls.length === 0 ||
            response.toolCalls.some((call) => !validToolCall(call))
          ) {
            activity?.decline(response.toolCalls.length, signal, "failed");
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
          if (toolDispatcher === undefined) {
            activity?.decline(response.toolCalls.length, signal, "refused");
            throw new UnexpectedToolCallError({
              sessionId,
              usage: usageTotal,
              cost: totalCost(),
              apiCalls,
            });
          }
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
            const tool = activity?.tool(signal);
            let admitted = false;
            try {
              if (signalAborted(signal) || veto || this.options.canDispatch?.() === false) {
                tool?.finish(signalAborted(signal) ? "cancelled" : "refused");
                return undefined;
              }
              admitted = true;
              tool?.admit();
              const run = () => toolDispatcher.dispatch(call);
              const dispatch = () =>
                cancellation.dispatch(call.name, () =>
                  inTool(() => (tool ? tool.dispatch(call, run) : run())),
                );
              const result = await (langfuse && call.name.startsWith("mcp_")
                ? langfuse.tool(signal, dispatch)
                : dispatch());
              tool?.finish("returned");
              return result;
            } catch (error) {
              tool?.finish(observedFailure(error, signal));
              if (!admitted || !this.options.canDispatch || !(error instanceof ConversationError))
                throw error;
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
              interruptedBeforeSubmission ? apiCalls : undefined,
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
        // #589. O aviso só deixa de ser pendente depois do commit do turno.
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
      // #569. A orientação consumiu a última iteração. Preserve o gasto anterior.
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
        interruptedBeforeSubmission ? apiCalls : undefined,
      );
    } catch (caught) {
      let error = caught;
      if (caught instanceof CompactionFailedError) {
        const { cause } = caught;
        if (isInterruptedResponse(cause)) error = cause;
        else if (ContinuationDenied.is(cause) || rejectedSummary)
          error = failedCall(cause, rejectedSummary, true);
      }
      const code = error instanceof ConversationError ? error.code : "TURN_FAILED";
      emit("turn.failed", code);
      // #589. A próxima chamada recebe o aviso da falha deste turno.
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
