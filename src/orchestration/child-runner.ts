import type { ClosableClient, ClientPool } from "../agent/client-pool.js";
import type { WorkflowActivity } from "../watch/workflow-activity.js";
import type { ChildActivity } from "./delegation-activity.js";
import { configureFor } from "../agent/client-pool.js";
import {
  AnthropicMessagesModel,
  ChatCompletionsModel,
  CompactionFailedError,
  ConversationCancelledError,
  ConversationRuntime,
  ConversationTurnFailedError,
  MaxIterationsError,
  ResponsesModel,
  terminalResponseError,
  type ConversationRuntimeOptions,
} from "../conversation/index.js";
import type { ModelTransport } from "../conversation/index.js";
import type { ProviderProfile } from "../providers/index.js";
import { formatProviderFailureMessage } from "../serialization/provider-error-message.js";
import type { SessionRepository } from "../state/index.js";
import {
  childToolDefinitions,
  createChildDispatch,
  RegistryToolDispatcher,
  toolError,
  toolResult,
} from "../tools/index.js";
import { composeToolCapacity } from "../tools/capacity.js";
import type { RegistryDispatch, ToolDefinition } from "../tools/index.js";
import { anthropicToolChoiceError } from "../transports/anthropic.js";
import {
  AnthropicMessagesClient,
  ChatCompletionsClient,
  classifyProviderError,
  type ErrorKind,
  type Usage,
  ResponsesClient,
  retryAfterSeconds,
} from "../transports/index.js";
import { ChildConversationRepository } from "./child-repository.js";
import { executionTier, TiersError, type Tier, type TierMap } from "../workflow/tiers.js";
import type { ChildRunner, CollectResult, SpawnConfig } from "./core.js";
import { NonClosingTransport } from "./non-closing-transport.js";
import { parseOutcomeSentinel } from "./outcome-sentinel.js";

export interface CreateChildRunnerOptions {
  readonly sessions: SessionRepository;
  readonly parentSessionId: string;
  readonly clientPool: ClientPool;
  readonly baseDispatch: RegistryDispatch;
  readonly parentToolDefinitions: readonly ToolDefinition[];
  readonly defaultModel: string;
  readonly cwd: string;
  readonly idSource: () => string;
  readonly clock: () => number;
  /** contract L10: the child's own leash, unrelated to LOHRA_MAX_ITERATIONS
   * (which bounds only the parent). Overridden per-spawn by
   * SpawnConfig.maxIterations (authored, 1-128), never by env. */
  readonly childMaxIterations: number;
  /** The same operator-configured price table commands/chat.ts loads for
   * the parent (loadPriceOverrides(pricing.json)) — a child's own turn
   * persists a real cost via ConversationRuntime.commitUsage, so an
   * override that applies to the parent's usage must apply to a child's
   * too. Absent means the built-in price table only, same as the parent
   * when no pricing.json exists. */
  readonly workflowActivity?: WorkflowActivity;
  readonly pricingOverrides?: ConversationRuntimeOptions["pricingOverrides"];
  /**
   * #987: the operator tier map (`workflow_tiers.json`), read per spawn by the
   * same fail-closed reader the workflow service uses (`readTiers`). Its
   * `execution` tier is the model a `delegate_task`/`spawn_session` child
   * runs on when its task names none. Absent means no tier map at all: the
   * child inherits `defaultModel`, exactly as before this issue.
   */
  readonly tiers?: () => TierMap | TiersError;
}

function nonEmpty(value: string | undefined): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Shared with the frozen prompt. StructuredOutput is a response, not a capability. */
export function operationalChildTools(
  config: SpawnConfig,
  parent: readonly ToolDefinition[],
): readonly ToolDefinition[] {
  if (config.toolLess === true) return [];
  if (config.workflowSandbox !== true) return childToolDefinitions(parent);
  // A dispatch wrapper alone need not restrict terminal. Keep the refusal in
  // sandboxDispatch even for a provider that invents an unadvertised call.
  return childToolDefinitions(
    parent.filter((tool) => tool.function.name !== "terminal").map(withoutShellHint),
  );
}

/** The built-in file tools also recommend shell alternatives. Adapt only
 * their descriptions before childToolDefinitions freezes the local copy. */
function withoutShellHint(tool: ToolDefinition): ToolDefinition {
  const { name, description } = tool.function;
  if (typeof description !== "string" || (name !== "read_file" && name !== "write_file")) {
    return tool;
  }
  const text = description
    .replace(" — prefer 'terminal' for that", "")
    .replace(" Prefer this over 'terminal' heredocs for anything but a trivial one-liner.", "");
  return { ...tool, function: { ...tool.function, description: text } };
}

/**
 * #987: the execution tier a child with no model of its own falls to — the
 * tier map is read HERE, per spawn, so a broken `workflow_tiers.json` throws
 * its `TiersError` into `createChildRunner`'s resolution `try`, which turns it
 * into a failed child with the named message (never a silent fallback to the
 * orchestrator's model). Not read at all when the task names a `model`, which
 * always wins, nor for a workflow leaf (`wrapDispatch` is set only by
 * `OrchestrationChildRuntime`): the engine already resolved its routing
 * (`routingOf`), where an explicit `tier` that has no model must keep
 * meaning "the orchestrator's", not "the execution tier's".
 */
function executionDefault(
  config: SpawnConfig,
  load: (() => TierMap | TiersError) | undefined,
): Tier | undefined {
  if (load === undefined || config.wrapDispatch !== undefined) return undefined;
  const tiers = load();
  if (tiers instanceof TiersError) throw tiers;
  return executionTier(tiers);
}

function buildTransport(client: ClosableClient, streaming: boolean): ModelTransport {
  if (client instanceof AnthropicMessagesClient)
    return new AnthropicMessagesModel(client, streaming);
  if (client instanceof ResponsesClient) return new ResponsesModel(client);
  return new ChatCompletionsModel(client as ChatCompletionsClient, streaming);
}

/**
 * Issue #578: turns `SpawnConfig.forcedTool` (`{name, schema}`, set by
 * `WorkflowEngine.collectLeaf` for a `tool_less` schema node,
 * `workflow/engine.ts:266`) into the synthetic tool definition this leaf's
 * own turn appends to its `toolDefinitions`, and whose name becomes that
 * turn's `toolChoice` (`ConversationRuntime.runTurn`'s own new option,
 * threaded to `ModelRequest.toolChoice` and from there into each of the
 * three transports' own `tool_choice` shape). `null` for a malformed
 * `forcedTool` (no non-empty string `name`) — same fail-open the engine's
 * own text fallback already covers (`extractForcedOutput`,
 * `workflow/engine-utils.ts`): a workflow-authored shape this runner cannot
 * make sense of never throws, it just runs the turn with no forcing at all.
 */
function forcedToolDefinition(
  forcedTool: Readonly<Record<string, unknown>> | undefined,
): ToolDefinition | null {
  if (forcedTool === undefined) return null;
  const name = forcedTool["name"];
  if (typeof name !== "string" || name.length === 0) return null;
  const schema = forcedTool["schema"];
  const parameters =
    schema !== null && typeof schema === "object" && !Array.isArray(schema)
      ? (schema as Readonly<Record<string, unknown>>)
      : { type: "object", properties: {} };
  return {
    type: "function",
    function: {
      name,
      description: "Return the leaf's final answer as this call's structured arguments.",
      parameters,
    },
  };
}

type LeafUsage = Usage | null;

/** Issue #568 (r2, veredito da PR #573): sums two usage readings —
 * `ConversationCancelledError.measuredUsage` (the turn's earlier completed
 * iterations; real, except one absorbed by a steer-driven interrupt folds
 * in its OWN estimate too — see that field's own doc, `errors.ts`) and
 * `.partialUsage` (this one call's own estimate, the call that got
 * aborted) — into the single figure `zeroResult` reports as the leaf's own
 * `usage`. A `null` side is a no-op (never zero-filled): `null, null`
 * stays `null` (nothing measured at all, the plain #232 gap), and either
 * side alone passes through unchanged (the common case — only one of the
 * two is ever non-null outside a multi-iteration cancel). */
function combineUsage(a: LeafUsage, b: LeafUsage): LeafUsage {
  if (a === null) return b;
  if (b === null) return a;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
  };
}

function zeroResult(
  status: CollectResult["status"],
  output: string,
  profile: ProviderProfile,
  model: string,
  usage: LeafUsage,
  errorKind: ErrorKind | null,
  retryAfter: number | null,
  usageIncomplete = false,
): CollectResult {
  return {
    status,
    output,
    tokensIn: usage?.inputTokens ?? 0,
    tokensOut: usage?.outputTokens ?? 0,
    cacheReadTokens: usage?.cacheReadTokens ?? 0,
    cacheWriteTokens: usage?.cacheWriteTokens ?? 0,
    reasoningTokens: usage?.reasoningTokens ?? 0,
    provider: profile.name,
    model,
    errorKind,
    retryAfter,
    // #232, #1279. Zero explícito é medido. Uma medição parcial ou
    // ausente mantém a incerteza do turno mesmo se há outros totais.
    usageUncertain: usage === null || usageIncomplete || usage.incomplete === true,
  };
}

/**
 * Builds the real ChildRunner: a fresh ConversationRuntime per turn, wired to
 * ClientPool (provider/model resolution — contract L1/L9), the child's own
 * SQLite-backed repository (L21, source:'orchestration'), and the inherited,
 * unedited child.ts allow-list dispatch (L2/L4, errata E2). systemPrompt is
 * accepted as an already-frozen string and never rebuilt — the caller
 * (OrchestrationCore's buildSubagentPrompt, captured once at spawn) owns
 * decision 25's freeze invariant; this function only reuses it.
 *
 * Effort overrides (SpawnConfig.effort) are forwarded via runTurn's own
 * effort input — added to ModelRequest/ConversationRuntime/the three
 * ModelTransport wrappers as a dedicated, coordinator-authorized additive
 * extension (mirroring drainMessages: absent means null, neutral for the
 * parent's own chat command, which never sets it since the oracle's own
 * parent CLI has no effort flag either).
 */
export function createChildRunner(options: CreateChildRunnerOptions): ChildRunner {
  return async (
    subId: string,
    config: SpawnConfig,
    systemPrompt: string,
    drainMessages: () => readonly Readonly<Record<string, unknown>>[],
    signal: AbortSignal,
    // Issue #520 (M16-S5, ADR 0005): OrchestrationCore's own per-call
    // interrupt hook, forwarded verbatim to the real turn loop's
    // `interruptSource` below — this function never calls `arm`/the
    // returned disarm itself, only threads the object through.
    interrupts?: { readonly arm: (abort: () => void) => () => void },
    delegation?: ChildActivity,
  ): Promise<CollectResult> => {
    // ChildRunner's contract (see core.ts) is to always RESOLVE, never
    // reject — OrchestrationCore.runAndTrack has no .catch, so a rejection
    // here would leave the SubSession entry permanently inFlight and,
    // worse, propagate through delegate()'s Promise.all and break L17's
    // per-task failure isolation for every OTHER task in the same batch.
    // Provider/model resolution (a real, reachable failure — an unknown or
    // unauthorized per-task override in delegate_task, or defense-in-depth
    // for spawn_session even though that path is pre-checked by the tool
    // intercept for the zero-registry-rows tripwire) therefore has to be
    // inside this try, not before it.
    const fallbackProvider = nonEmpty(config.provider) ?? "unknown";
    // Uma tarefa com modelo em branco herda a mesma rota de uma tarefa sem modelo.
    const explicitModel =
      typeof config.model === "string" && config.model.trim() ? config.model : null;
    const fallbackModel = explicitModel ?? options.defaultModel;
    try {
      const inherited =
        explicitModel === null ? executionDefault(config, options.tiers) : undefined;
      const providerOverride = nonEmpty(config.provider) ?? inherited?.provider ?? null;
      const configured = await configureFor(options.clientPool, {
        provider: providerOverride,
        model: explicitModel ?? inherited?.model ?? null,
        forcedTool: config.forcedTool ?? null,
      });
      const configuredProvider = configured?.["provider"] as ProviderProfile | undefined;
      const configuredClient = configured?.["client"] as ClosableClient | undefined;
      const [profile, client]: readonly [ProviderProfile, ClosableClient] =
        configuredProvider !== undefined && configuredClient !== undefined
          ? [configuredProvider, configuredClient]
          : await options.clientPool.get(null);
      const model = (configured?.["model"] as string | undefined) ?? options.defaultModel;
      const effort = nonEmpty(config.effort) ?? inherited?.effort ?? null;
      const maxIterations = config.maxIterations ?? options.childMaxIterations;
      // Issue #578: `forcedDefinition` is `null` for the common case (no
      // schema forced on this leaf) — `toolDefinitions`/`runTurn`'s own
      // `toolChoice` below stay byte-identical to every call before this
      // issue existed.
      const forcedTool = configured?.["forcedTool"] as
        Readonly<Record<string, unknown>> | undefined;
      const forcedDefinition =
        config.toolLess === true && forcedTool?.["name"] !== "StructuredOutput"
          ? null
          : forcedToolDefinition(forcedTool);

      // Recuse a rota resolvida antes de abrir a sessão ou iniciar o turno,
      // inclusive a compactação que pode fazer sua própria chamada de modelo.
      if (forcedDefinition !== null && client instanceof AnthropicMessagesClient) {
        const error = anthropicToolChoiceError(model);
        if (error !== undefined) {
          return zeroResult("error", error, profile, model, null, "tool_choice_unsupported", null);
        }
      }

      // ConversationRuntime.runTurn() only creates a session when sessionId
      // is OMITTED (letting its own idSource() mint one); an explicit
      // sessionId with no existing row throws SESSION_NOT_FOUND instead.
      // OrchestrationCore already minted subId before calling this runner,
      // so the row has to be created here, once, before the first turn —
      // every later steer-driven resurrection then hits the "existing
      // session" branch naturally.
      const repository = new ChildConversationRepository(options.sessions, options.parentSessionId);
      if (repository.session(subId) === null) {
        repository.createSession({ id: subId, systemPrompt, model, cwd: options.cwd });
      }

      const childDispatch = composeToolCapacity(
        options.baseDispatch,
        (base) =>
          createChildDispatch((name, args) =>
            name === "terminal" ? base(name, args, { signal }) : base(name, args),
          ),
        undefined,
        { signal },
      );
      // The leaf sandbox wrap (workflow durable leaves, #107) applies ON TOP
      // of the child allow-list dispatch, never in place of it — the
      // exclusions in child.ts:57-78 still run first, and only what they let
      // through ever reaches the sandbox's fs/egress/taint checks.
      const dispatch =
        config.wrapDispatch === undefined
          ? childDispatch
          : config.wrapDispatch(childDispatch, subId);
      const baseToolDefinitions = operationalChildTools(config, options.parentToolDefinitions);
      const toolDefinitions =
        forcedDefinition === null
          ? baseToolDefinitions
          : Object.freeze([...baseToolDefinitions, forcedDefinition]);
      // Issue #578/#602: the synthetic tool is intercepted BEFORE the
      // sandbox wrap/real registry ever see it — it names no real
      // capability (fs/egress/taint) and exists only to carry the leaf's
      // structured answer back as this call's own arguments; routing it
      // through `dispatch` would either hit the sandbox's fail-closed
      // `denyAllDispatch` (counted as a spurious refusal, #246) or the real
      // registry's "unknown tool" (never registered), stalling the schema
      // instead of completing it. The acknowledgement's content is never
      // read by anything — `extractForcedOutput`
      // (`workflow/engine-utils.ts`) reads the CALL's own arguments off
      // `ConversationTurnResult.toolCalls` below, not this result string.
      // The provider can send a call it was never offered. Check the exact
      // synthetic name before denying everything else, even on later iterations.
      const structuredOutputDispatch: RegistryDispatch = (name, args) => {
        if (forcedDefinition !== null && name === forcedDefinition.function.name)
          return Promise.resolve(toolResult({ received: true }));
        if (config.toolLess === true)
          return Promise.resolve(
            toolError("tool_less: operational tools are disabled for this child"),
          );
        return dispatch(name, args);
      };
      // Issue #594 (achado 4): no `eventSink` wired here on purpose — a
      // leaf's own `model.request.interrupted`/`turn.*` events (`runtime.ts`)
      // never reach the `workflow_steer` audit path (`workflow/steer-tool.ts`)
      // this way. Documented, not fixed: wiring one is a real, separate
      // change — `interrupted` already reaches `leaf.steered` through
      // `steer()`'s OWN outcome (`SteerOutcome`, never through this leaf's
      // events), and `partial` already reaches `leaf.failed`/`leaf.completed`
      // (`RunResult.partialLeaves`) through `CollectResult` — out of this
      // S-sized issue's scope (no contract change, `## Fora de escopo`).
      const transport = new NonClosingTransport(buildTransport(client, true));
      const activity = delegation ?? options.workflowActivity?.child(config, subId);
      const runtime = new ConversationRuntime({
        ...(activity ? { activity } : {}),
        childTraceNode: config.traceNode ?? { key: subId, reviewer: false },
        repository,
        transport,
        promptSnapshot: () => systemPrompt,
        toolDefinitions,
        toolDispatcher: new RegistryToolDispatcher(structuredOutputDispatch),
        idSource: options.idSource,
        clock: options.clock,
        maxTokens: profile.defaultMaxTokens,
        maxIterations,
        pricingOverrides: options.pricingOverrides,
      });

      try {
        const result = await runtime.runTurn({
          input: config.prompt,
          provider: profile.name,
          model,
          cwd: options.cwd,
          sessionId: subId,
          drainMessages,
          effort,
          ...(forcedDefinition === null ? {} : { toolChoice: forcedDefinition.function.name }),
          signal,
          ...(interrupts === undefined ? {} : { interruptSource: interrupts }),
        });
        // A committed turn has already paid for all its iterations. If the
        // answer was cut short, neither its text nor an earlier tool result
        // can serve as the leaf's answer, even when it looks well-formed.
        const truncated = terminalResponseError(result);
        if (truncated !== null) {
          const failure = zeroResult(
            "error",
            truncated,
            profile,
            model,
            result.usageTotal,
            "output_truncated",
            null,
            transport.usageIncomplete,
          );
          return result.partialCalls !== undefined && result.partialCalls > 0
            ? { ...failure, partial: true, usageUncertain: true }
            : failure;
        }
        const content = result.response.content ?? "";
        // #429 (M10-S8): a turn that finishes with no final text AND no tool
        // calls executed anywhere in it is DEAD — the engine already treats
        // empty output as needing a respawn (isEmptyOutput, engine.ts); this
        // only gives that case a name instead of leaving errorKind null.
        // status/output are untouched (still "complete"/content) — the kind
        // only names, per the issue's decision 3 (aditivo, precedente #232).
        const isDeadTurn = content.trim() === "" && (result.toolCalls?.length ?? 0) === 0;
        const completeResult = zeroResult(
          "complete",
          content,
          profile,
          model,
          result.usageTotal,
          isDeadTurn ? "dead_turn" : null,
          null,
          transport.usageIncomplete,
        );
        // Issue #578: every tool call this turn actually executed (ANY
        // iteration, not just the forced one) — `extractForcedOutput`
        // (`workflow/engine-utils.ts`) is the only production reader,
        // looking for `StructuredOutput` specifically; absent/empty stays
        // absent so a `CollectResult` fixture from before this issue is
        // untouched. Issue #602 (achado menor): kept UNFILTERED here on
        // purpose rather than narrowed to `forcedDefinition`'s own name —
        // `CollectResult.toolCalls`'s own doc (`orchestration/core.ts`)
        // already commits to "forwarded verbatim", and narrowing it here
        // would silently break that contract for any future reader without
        // a compile-time signal (the field is a plain array, not tied to
        // `forced`/`SpawnConfig` in its own type).
        const toolCallsField =
          result.toolCalls !== undefined && result.toolCalls.length > 0
            ? { toolCalls: result.toolCalls.map((call) => ({ ...call })) }
            : {};
        // Issue #583: the subagent's own return-contract sentinel (last
        // non-blank line of `content`) — `null` when it never wrote one.
        // Purely additive: never touches `status`/`errorKind` above, so a
        // leaf that ends its text with `failed: …` still reports
        // `status: "complete"`/`errorKind: null` (unless it's ALSO a dead
        // turn, unrelated to this field) exactly as before this issue.
        const outcome = parseOutcomeSentinel(content);
        // Issue #520 (D3, M16-S5, ADR 0005): a turn that COMPLETED still
        // spent part of its usage on a call abandoned mid-stream (a steer
        // interrupt the loop absorbed with `continue`, never surfaced as a
        // failure) — `usageTotal` above already includes that ESTIMATED
        // portion (`ConversationRuntime.runTurn`'s own accounting), so the
        // result carries the same `partial`/forced `usageUncertain` markers
        // a cancelled turn with a partial gets, never a silent "fully
        // measured" claim.
        return result.partialCalls !== undefined && result.partialCalls > 0
          ? { ...completeResult, ...toolCallsField, outcome, partial: true, usageUncertain: true }
          : { ...completeResult, ...toolCallsField, outcome };
      } catch (error) {
        if (error instanceof ConversationCancelledError) {
          // #518 (M16-S3, ADR 0005) + #568 (r2, veredito da PR #573): the
          // leaf's reported `usage` is the SUM of whatever usage the
          // turn's earlier iterations already accumulated
          // (`error.measuredUsage` — real, EXCEPT a steer-absorbed
          // iteration folds in its own estimate too, and a preflight
          // compaction summarize call is real too, see that field's own
          // doc, `errors.ts`, issue #569) and this call's own ESTIMATE
          // (`error.partialUsage`) — `combineUsage` above, never merged
          // upstream. `usageUncertain` is forced `true` regardless of what
          // `zeroResult`'s own null-check would have computed: even a
          // fully-real `measuredUsage` with no estimate at all is still
          // "as of the cancel", never a final, provider-confirmed total
          // the way a COMPLETED turn's usage is.
          //
          // `partial` stays derived from `partialUsage !== null` ALONE —
          // never from the combined `usage` — matching
          // `RunResult.partialLeaves`'s contract (`core.ts`,
          // `workflow/runtime.ts`, `builtin-definitions.ts`: a leaf counts
          // as partial only when its usage includes an ESTIMATED portion).
          // A cancel via `isAbortOf`'s 2nd/3rd form (no `StreamAbortedError`
          // to estimate from) after an earlier iteration already completed
          // for real reports that real `measuredUsage` as `usage`, but is
          // NOT partial — `partialUsage` itself has nothing estimated
          // (whether `measuredUsage` does, from an EARLIER steer-absorbed
          // iteration, is #520's own concern, out of #568's scope).
          // `partialUsage === null` and `measuredUsage === null` together
          // (pre-issuance cancel, or a single-call turn — with no preflight
          // compaction of its own either, issue #569 — aborted by a
          // non-StreamAbortedError form) stays the plain #232 "never
          // measured" gap this already was before #568.
          const usage = combineUsage(error.measuredUsage, error.partialUsage);
          return {
            ...zeroResult("interrupted", "", profile, model, usage, "cancelled", null),
            usageUncertain: true,
            partial: error.partialUsage !== null,
          };
        }
        if (error instanceof MaxIterationsError) {
          // Issue #594 (achado 1, residual de M21): `error.partialCalls > 0`
          // (mirrors `ConversationTurnResult.partialCalls`, carried through
          // `MaxIterationsError` for exactly this) means `error.usage`
          // includes at least one call's own ESTIMATE (`estimatePartialUsage`,
          // folded in per-call by `runtime.ts` before this ever throws) —
          // never a final, provider-confirmed total. Forcing `partial`/
          // `usageUncertain` here mirrors the completed-turn branch above
          // (`result.partialCalls > 0`) and the cancelled-turn branch below
          // (`error.partialUsage !== null`): never a silent "fully measured"
          // claim. A genuine cap-hit after real, completed iterations (every
          // call this turn made settled for real, `partialCalls === 0`) keeps
          // reporting real usage exactly as before this issue
          // (`tests/orchestration-child-runner.test.ts`, "maps
          // MaxIterationsError to status:'error' with the child's own
          // leash"). Superseded `stopReason === "interrupted"` alone (PR
          // #591, r2): a false negative when a steer absorbed on an EARLIER
          // iteration has its cap hit by a LATER, normally-completed one
          // (`stopReason: "pause"`/`"tool_calls"`) — `chat.ts` also reads
          // `bounded.stopReason` (forwarded verbatim into the envelope's own
          // `stop_reason`), so it was never this branch's sole reader either,
          // though nothing else DISCRIMINATES on its value.
          const base = zeroResult(
            "error",
            error.message,
            profile,
            model,
            error.usage,
            null,
            null,
            transport.usageIncomplete,
          );
          return error.partialCalls > 0 ? { ...base, partial: true, usageUncertain: true } : base;
        }
        const cause = error instanceof Error ? error.cause : undefined;
        const errorKind = classifyProviderError(cause);
        const retryAfter = errorKind === "quota_exhausted" ? retryAfterSeconds(cause) : null;
        const message = formatProviderFailureMessage(error);
        if (
          (error instanceof ConversationTurnFailedError ||
            error instanceof CompactionFailedError) &&
          error.chatSubmitted !== undefined
        ) {
          const failed = zeroResult(
            "error",
            message,
            profile,
            model,
            error.usageTotal ?? null,
            errorKind,
            retryAfter,
          );
          return (error.partialCalls ?? 0) > 0
            ? { ...failed, partial: true, usageUncertain: true }
            : failed;
        }
        return zeroResult("error", message, profile, model, null, errorKind, retryAfter);
      }
    } catch (resolutionError) {
      const message =
        resolutionError instanceof Error ? resolutionError.message : String(resolutionError);
      return {
        status: "error",
        output: message,
        tokensIn: 0,
        tokensOut: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        provider: fallbackProvider,
        model: fallbackModel,
        errorKind: null,
        retryAfter: null,
        // "erro de resolução" (#232) — provider/model never resolved, so no
        // call was ever attempted; the zero counters above are unmeasured.
        usageUncertain: true,
      };
    }
  };
}
