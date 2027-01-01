import { Delegation, type ChildActivity, type DelegationActivity } from "./delegation-activity.js";
import { ConcurrencyGate } from "./concurrency-gate.js";
import { logOrchestrationFailure } from "./failure-log.js";
import { wrapSteerInbox } from "./steer-inbox.js";
import type { ErrorKind } from "../transports/error-kinds.js";
// Type-only: erased at emit, so this never creates a RUNTIME import cycle
// even though `workflow/orchestration-runtime.ts` imports the other way
// (`../orchestration/core.js`). `core.ts` only needs the shape to store it
// on a `SubSessionEntry` for S2's `leaf.steered` audit event (issue #423)
// — it never reads a field off it itself.
import type { CausalContext } from "../workflow/runtime.js";
import type { SubagentOutcome } from "./outcome-sentinel.js";

export type SubSessionStatus = "running" | "complete" | "error" | "interrupted";

/** Ceiling on a single leaf's PENDING inbox (issue #422, invariant 3:
 * budget/fan-out never unbounded) — this bounds `entry.inbox.length` at the
 * instant of a `steer()` call while the leaf is busy, never a lifetime
 * total: `drainInboxFor` (the runner's own per-iteration hook) frees a slot
 * every time it runs, and a steer-driven RESURRECTION (idle/terminal leaf)
 * never touches the inbox at all, so it can never be capped by this either.
 * PR #431 round 2 (revisor, reproduced): an earlier lifetime-counter version
 * of this cap made `delegate_task`'s resume-loop die permanently on its
 * 11th turn even though each turn drained cleanly — the gap the map (§8)
 * actually names is the unbounded INBOX, not a cap on how many times a leaf
 * may ever be steered. Named so a mutant that inlines a different number is
 * visible in a diff/review, not just in test output. */
export const MAX_PENDING_STEERS_PER_LEAF = 10;

export interface CollectResult {
  readonly status: SubSessionStatus;
  readonly output: string;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly provider: string;
  readonly model: string;
  readonly errorKind: ErrorKind | null;
  readonly retryAfter: number | null;
  /** True when this turn never measured real usage — the leaf died before
   * reporting (cancelled), the provider call itself failed, or resolving
   * the provider/model never reached a call at all. Contadores acima ficam
   * em zero nesses casos, mas MARCADOS: nunca confundidos com um turno que
   * genuinely spent zero tokens (issue #232). */
  readonly usageUncertain?: boolean;
  /** True when `tokensIn`/`tokensOut` above INCLUDE a portion ESTIMATED from
   * a call aborted in flight (ADR 0005, #518/M16-S3) — always implies
   * `usageUncertain: true`, but not the reverse (#232's plain "never
   * measured" gap has no partial to speak of). Absent/false = nothing
   * estimated; carried verbatim through to `ChildResult.partial`
   * (`orchestration-runtime.ts`) and from there to `RunResult.partialLeaves`
   * / `leaf.failed` (#517). */
  readonly partial?: boolean;
  /** Issue #578: every tool call the leaf's OWN turn actually executed —
   * `createChildRunner`'s own `ConversationTurnResult.toolCalls`, forwarded
   * verbatim. The only production reader is a forced-schema leaf's
   * `StructuredOutput` call (`workflow/engine-utils.ts`'s own
   * `extractForcedOutput`, via `ChildResult.toolCalls`,
   * `orchestration-runtime.ts`'s `resultFrom`) — absent/empty for every
   * turn that never called a tool, keeping every `CollectResult` fixture
   * from before this issue byte-identical. */
  readonly toolCalls?: readonly Readonly<Record<string, unknown>>[];
  /** Issue #583: the sentinel line the subagent's own final turn ended
   * with (`result:`/`failed:`/`needs input:`, `outcome-sentinel.ts`),
   * `null` when the turn's last line matched none of them. Set only on a
   * "complete" turn that actually produced text (`child-runner.ts`) —
   * absent on "error"/"interrupted"/resolution-failure paths, where there
   * is no model text to read a sentinel from. Purely additive metadata:
   * never changes `status`/`errorKind` — a leaf that writes `failed: …` in
   * its own text still reports `status: "complete"` here, same as before
   * this issue, so every `CollectResult` fixture predating it stays
   * byte-identical. */
  readonly outcome?: SubagentOutcome | null;
}

/** A child's async tool dispatch: `(name, args) => Promise<string>`, the
 * shape `createChildDispatch` already returns (child.ts:57-59). */
export type ChildToolDispatch = (
  name: string,
  args: Readonly<Record<string, unknown>>,
) => Promise<string>;

export interface SpawnConfig {
  /** Match the catalog to the workflow sandbox. A generic dispatch wrapper
   * can also be used by a regular child and implies no such restriction. */
  readonly workflowSandbox?: true;
  readonly traceNode?: { readonly key: string; readonly reviewer: boolean };
  readonly prompt: string;
  readonly model?: string;
  readonly provider?: string;
  readonly effort?: string;
  readonly maxIterations?: number;
  /** Restrict both the advertised catalog and dispatch, even without a schema.
   * Only the synthetic StructuredOutput response may be requested separately. */
  readonly toolLess?: boolean;
  /**
   * Issue #578: the workflow engine's own forced-schema request
   * (`{name: "StructuredOutput", schema}`, `WorkflowEngine.collectLeaf`,
   * `workflow/engine.ts:266`, only for a `tool_less` schema node) — carried
   * verbatim from `ChildSpawnRequest.forcedTool` (`workflow/runtime.ts`)
   * through `OrchestrationChildRuntime.spawn` (`workflow/orchestration-
   * runtime.ts`) to here. `createChildRunner` (`child-runner.ts`) is the
   * only reader: it turns this into a synthetic tool definition appended to
   * the leaf's own `toolDefinitions` and names it as that turn's
   * `toolChoice`, so the three transports each force their own
   * `tool_choice` shape (`chat-completions.ts`/`anthropic-messages.ts`/
   * `responses.ts`). `spawn_session`/`delegate_task` (tools.ts) never set
   * it, so their children are unaffected — same opt-in shape as
   * `wrapDispatch` below. Carried through steer()'s idle/terminal
   * resurrection the same way (`entry.originalConfig`'s spread already
   * includes it).
   */
  readonly forcedTool?: Readonly<Record<string, unknown>>;
  /**
   * Opt-in per-leaf dispatch wrapper (workflow durable leaves, issue #107).
   * `OrchestrationChildRuntime.spawn` sets this from the acquisition's
   * installed leaf sandbox; `spawn_session`/`delegate_task` (tools.ts) never
   * set it, so their children are unaffected. Applied in child-runner.ts on
   * top of `createChildDispatch(baseDispatch)` — never in place of it, so the
   * child allow-list exclusions (child.ts:57-78) still run first. Carried
   * verbatim through steer()'s idle/terminal resurrection via
   * `entry.originalConfig` (no change needed there: the spread already
   * includes whatever this field holds). Issue #367: carries `subId` too —
   * `OrchestrationChildRuntime.spawn` cannot know it in advance (it is what
   * `core.spawn` is about to mint), so the wrap it returns reads `subId` from
   * this SECOND argument instead, supplied by `createChildRunner` once the id
   * is already in scope.
   */
  readonly wrapDispatch?: (base: ChildToolDispatch, subId: string) => ChildToolDispatch;
}

/**
 * Runs one child turn to completion and resolves with its outcome — never
 * rejects. A child that fails, is interrupted, or hits a provider error
 * resolves with status "error"/"interrupted" and the relevant fields set;
 * rejection is reserved for programming errors in the runner itself, not
 * for anything the oracle's contract classifies as a child outcome.
 *
 * systemPrompt is the FROZEN subagent prompt text for this sub_id (contract
 * decision 25) — captured once by the registry at spawn and handed to every
 * subsequent call for the same sub_id verbatim. The runner must never build
 * its own prompt text; it only ever receives what the registry already froze.
 *
 * drainMessages must be threaded straight into the real turn loop's own
 * per-iteration injection hook (ConversationRuntime's drainMessages option)
 * — it returns whatever steer_session has queued for this child, already
 * wrapped into the busy-form <system-reminder> message (contract decision 6
 * / L6), or an empty array when nothing is pending. The runner must not
 * drain steer input any other way.
 *
 * signal must be threaded straight into the real turn loop's own cancellation
 * hook (ConversationRuntime's signal option) — the same cooperative,
 * checked-between-iterations mechanism as the parent's own Ctrl-C, AND (ADR
 * 0005, issue #518) an abort of an upstream call already in progress: the
 * turn loop's own `isAbortOf` recognizes a stream torn down mid-flight and
 * resolves as `interrupted`/`cancelled` with an estimated partial usage
 * instead of a generic provider failure. shutdown() is this signal's only
 * trigger today (contract L16).
 *
 * interrupts (issue #520, M16-S5, ADR 0005) is OPTIONAL — every runChild
 * fake predating this issue (34 across tests/) keeps compiling and running
 * unchanged, since a function value with fewer parameters than a type
 * declares is assignable wherever that type is expected. A real runner
 * (`createChildRunner`, child-runner.ts) threads it straight into the real
 * turn loop's own `interruptSource` (`ConversationRuntime.runTurn`): armed
 * once per provider call, it lets `core.steer` on a busy leaf tear down a
 * call already in flight instead of only queuing into the inbox for the
 * NEXT call.
 */
export type ChildRunner = (
  subId: string,
  config: SpawnConfig,
  systemPrompt: string,
  drainMessages: () => readonly Readonly<Record<string, unknown>>[],
  signal: AbortSignal,
  interrupts?: {
    readonly arm: (abort: () => void) => () => void;
  },
  activity?: ChildActivity,
) => Promise<CollectResult>;

export interface OrchestrationCoreOptions {
  readonly activity?: DelegationActivity;
  readonly runChild: ChildRunner;
  readonly idSource: () => string;
  readonly maxSubsessions: number;
  /** Bounds how many children actually run runChild at once (contract
   * decision 8 / assertions 24-27, --max-parallel/LOHRA_MAX_PARALLEL). A
   * child spawned beyond this limit is registered and collectable
   * immediately — spawn stays non-blocking — but its runChild call doesn't
   * start until a slot frees, matching the oracle's queued-in-pool
   * semantics (L6). */
  readonly maxParallel: number;
  /** Builds the subagent system prompt text. Called exactly once per spawned
   * child — the registry freezes the result on the SubSession entry and
   * never calls this again for that sub_id, including across steer-driven
   * later turns (contract decision 25 / assertion 51). */
  readonly buildSubagentPrompt: (config: SpawnConfig) => string;
}

export type CollectOutcome =
  | { readonly kind: "not-found" }
  | { readonly kind: "pending" }
  | { readonly kind: "settled"; readonly result: CollectResult };

export interface DelegateOutcome {
  readonly subId: string;
  readonly status: SubSessionStatus;
  readonly summary: string;
  /** #429 (M10-S8): copied straight from the `CollectResult` `collect()`
   * already had and used to discard — acrescentados no fim (precedente
   * #232), nunca antes das 3 chaves originais. `null` is the settled-with-no-result
   * fallback (`outcome.kind !== "settled"`, unreachable with `collect(subId,
   * true)` in practice but typed defensively), mirroring `collect_session`'s
   * own pending envelope rather than inventing an empty string/zero that
   * would look measured. */
  readonly errorKind: ErrorKind | null;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly provider: string | null;
  readonly model: string | null;
  /** Issue #583: copied straight from the `CollectResult` this outcome was
   * built from, defaulting to `null` on the same settled-with-no-result
   * fallback as `errorKind` above — never a claim that a turn without a
   * sentinel "failed" to produce one. */
  readonly outcome: SubagentOutcome | null;
}

/** "(subagent produced no output)" for an empty-output success, textually
 * distinct from an error (contract L17) — shared by delegate()'s own batch
 * path and any caller building a single-result batch envelope from a
 * resume_id steer+collect (delegate_task's resume form), so the two never
 * drift into producing different text for the same underlying result. */
export function summarizeCollectResult(result: CollectResult | null): string {
  if (result === null) return "";
  if (result.status === "complete" && result.output === "") return "(subagent produced no output)";
  return result.output;
}

/** Nenhum provedor foi resolvido ou chamado. Neste caso o gasto é zero
 * conhecido, inclusive se havia um perfil ou modelo pedido na configuração. */
function cancelledBeforeDispatch(previous: CollectResult | null): CollectResult {
  return {
    status: "interrupted",
    output: "",
    tokensIn: 0,
    tokensOut: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    provider: "unknown",
    model: "unknown",
    errorKind: "cancelled",
    retryAfter: null,
    usageUncertain: previous?.usageUncertain === true,
    ...(previous?.partial ? { partial: true } : {}),
  };
}

/** O executor pode rejeitar até com null ou undefined. O discriminante
 * distingue esse defeito de qualquer resultado normal do filho. */
interface ExecutorFailure {
  readonly status: "executor-failure";
  readonly cause: unknown;
  observed: boolean;
}

type TurnEnd = CollectResult | ExecutorFailure;

/** Drene inclusive os pares de um executor defeituoso, na ordem do pedido. */
async function drainAll<T>(
  tasks: readonly Promise<T>[],
  prior: readonly unknown[] = [],
): Promise<T[]> {
  const results: T[] = [];
  const causes = [...prior];
  for (const settled of await Promise.allSettled(tasks)) {
    if (settled.status === "fulfilled") results.push(settled.value);
    else causes.push(settled.reason);
  }
  if (causes.length === 1) throw causes[0];
  if (causes.length > 1) throw new AggregateError(causes, "Falhas na orquestração de filhos");
  return results;
}

interface SubSessionEntry {
  activity: Delegation | undefined;
  resultActivity: Delegation | undefined;
  readonly subId: string;
  readonly systemPrompt: string;
  /** The original spawn overrides (model/provider/effort/maxIterations),
   * reused verbatim on an idle/terminal steer resurrection — steer_session
   * carries no override arguments of its own. */
  readonly originalConfig: SpawnConfig;
  /** Publicly observable via collect(wait:false) — stays STALE during a
   * steer-driven resurrection until the new turn actually settles (contract
   * L7 / ADR-T13-05: reproduced deliberately, not fixed). */
  status: SubSessionStatus;
  result: CollectResult | null;
  /** Sobrepõe o último resultado para consulta, preservando o consumo medido. */
  failure: ExecutorFailure | undefined;
  /** True from the moment ANY turn (initial or steer-resurrected) starts
   * until it settles — independent of the possibly-stale status/result
   * above. This, not `result === null`, is what steer() must consult to
   * tell busy from idle: after a resurrection, `result` stays stale on
   * purpose (L7), so checking it for busyness would wrongly treat an
   * already-busy resurrected child as idle and start a second, redundant
   * turn instead of queuing into the inbox. */
  inFlight: boolean;
  /** The LATEST turn's promise. collect(wait:true) always awaits this one,
   * never the possibly-stale `result` above — reassigned on every steer
   * resurrection so a wait always tracks the turn actually in flight. */
  promise: Promise<TurnEnd>;
  /** Backs the LATEST turn's cancellation signal — reassigned alongside
   * `promise` on every steer resurrection so shutdown() always aborts the
   * turn actually in flight, never a stale controller from an earlier one. */
  abortController: AbortController;
  /** Pending raw steer texts, merged into one <system-reminder> message and
   * drained by the runner's own iteration loop while this child is busy or
   * queued-in-pool (contract L6). */
  readonly inbox: string[];
  /** Issue #520 (M16-S5, ADR 0005): the CURRENT provider call's abort
   * trigger, armed by `runAndTrack`'s own `interrupts.arm` hook right
   * before the turn loop issues that call (`ConversationRuntime.runTurn`'s
   * `interruptSource`) and cleared back to `null` the moment that call
   * settles, win or lose — never armed between calls (running a tool,
   * between iterations). `null` means either no turn has started a call
   * yet OR the leaf is between calls right now: `steer()`'s busy branch
   * reads this to decide D2 (a steer on a busy leaf interrupts a call
   * ACTUALLY in flight, never one that merely might start later). */
  interrupt: (() => void) | null;
  /** The causal identity attached to the MOST RECENT accepted steer() call,
   * if any — stored for S2's `leaf.steered` audit event (issue #423); never
   * consulted by steer()/collect() themselves. A refused call never
   * overwrites this, so it always reflects the last steer that actually
   * took effect. */
  causal?: CausalContext;
}

/**
 * The in-process registry backing spawn_session/collect_session. Spawn is
 * non-blocking by construction: it starts runChild and returns immediately,
 * proven by call order in tests, never by latency (contract L5).
 *
 * Eviction mirrors the oracle's _evict_if_needed (L9): it runs on spawn,
 * removes only a terminal entry (never running), and the registry cap is a
 * target, not a barrier — spawning over cap with no terminal entry to evict
 * leaves the registry above cap rather than blocking or erroring.
 */
export class OrchestrationCore {
  private readonly entries = new Map<string, SubSessionEntry>();
  private readonly insertionOrder: string[] = [];
  private readonly gate: ConcurrencyGate;
  private readonly displaced = new Set<ExecutorFailure>();

  public constructor(private readonly options: OrchestrationCoreOptions) {
    this.gate = new ConcurrencyGate(options.maxParallel);
  }

  public get size(): number {
    return this.entries.size;
  }

  /** The frozen subagent prompt captured at spawn for this sub_id (contract
   * decision 25) — undefined for an unknown sub_id. */
  public getSubagentPrompt(subId: string): string | undefined {
    return this.entries.get(subId)?.systemPrompt;
  }

  public spawn(config: SpawnConfig): { readonly subId: string } {
    this.evictOneTerminalIfOverCap();
    const subId = this.options.idSource();
    const systemPrompt = this.options.buildSubagentPrompt(config);
    // A auditoria de workflow é outra origem. Nunca rotule uma etapa como avulsa.
    const activity = config.workflowSandbox ? undefined : Delegation.assign(this.options.activity);
    const { promise, abortController } = this.runAndTrack(subId, config, systemPrompt, activity);
    this.entries.set(subId, {
      subId,
      systemPrompt,
      originalConfig: config,
      activity,
      resultActivity: undefined,
      status: "running",
      result: null,
      failure: undefined,
      inFlight: true,
      promise,
      abortController,
      inbox: [],
      interrupt: null,
    });
    this.insertionOrder.push(subId);
    return { subId };
  }

  /** L5/L17: aguarda todos e conserva a ordem. Erros de provedor continuam
   * sendo resultados. Defeitos internos só são propagados ao fim do lote. */
  public async delegate(
    tasks: readonly string[],
    overrides: Omit<SpawnConfig, "prompt"> = {},
  ): Promise<readonly DelegateOutcome[]> {
    const spawned = [];
    const errors: unknown[] = [];
    try {
      for (const prompt of tasks) spawned.push(this.spawn({ ...overrides, prompt }));
    } catch (error) {
      // Uma recusa de admissão não dispensa a espera pelos filhos já aceitos.
      errors.push(error);
    }
    return drainAll(
      spawned.map(async ({ subId }): Promise<DelegateOutcome> => {
        const outcome = await this.collect(subId, true);
        const result = outcome.kind === "settled" ? outcome.result : null;
        return {
          subId,
          status: result?.status ?? "error",
          summary: summarizeCollectResult(result),
          errorKind: result?.errorKind ?? null,
          tokensIn: result?.tokensIn ?? 0,
          tokensOut: result?.tokensOut ?? 0,
          provider: result?.provider ?? null,
          model: result?.model ?? null,
          outcome: result?.outcome ?? null,
        };
      }),
      errors,
    );
  }

  /**
   * Injects raw text into a running/queued child's inbox (busy or
   * queued-in-pool, contract L6) — returns queued:true; or resurrects an
   * idle/terminal child with the text as a new turn's raw input — returns
   * queued:false. Returns null for an unknown sub_id (caller maps this to
   * "no sub-session"). Busy is determined by `inFlight`, not by `result`:
   * a queued-in-pool child (never yet made an upstream call because the
   * concurrency gate hasn't admitted it) is inFlight too, correctly treated
   * as busy; a resurrected child mid-second-turn is ALSO inFlight even
   * though its `result` is still the stale first-turn value (L7) — steering
   * it again must queue, not start a redundant third turn.
   *
   * `causal` (issue #422) is optional and carried straight from the caller
   * (`OrchestrationChildRuntime.steer`, `ChildRuntime.steer`'s 3rd
   * argument) — stored on the entry for S2's audit event, never consulted
   * here.
   *
   * Above `MAX_PENDING_STEERS_PER_LEAF` texts already sitting in `inbox`
   * (busy path only — a resurrection never touches the inbox, so it is
   * never capped by this), this refuses instead of queuing: never throws (a
   * fault here would abort whatever caller triggered it — the schema-retry
   * loop, an operator tool, or `delegate_task`'s resume path — none of
   * which should crash over a fan-out limit) and never silently drops the
   * text either — the caller gets `refused: "steer_cap"` back to act on.
   * Production callers (`orchestration/tools.ts`) turn this into a named
   * `toolError` instead of the byte-identical success envelope a bare
   * `{queued: false}` would otherwise produce (PR #431 round 2).
   */
  public steer(
    subId: string,
    text: string,
    causal?: CausalContext,
  ): {
    readonly queued: boolean;
    readonly refused?: "steer_cap";
    readonly interrupted?: boolean;
  } | null {
    const entry = this.entries.get(subId);
    if (entry === undefined) return null;
    if (entry.inFlight) {
      if (entry.inbox.length >= MAX_PENDING_STEERS_PER_LEAF) {
        return { queued: false, refused: "steer_cap" };
      }
      if (causal !== undefined) entry.causal = causal;
      entry.inbox.push(text);
      entry.activity?.emit("steered");
      // Issue #520 (D2 adotado por default): EVERY steer on a busy leaf
      // with a call actually in flight interrupts it — never opt-in, never
      // restricted to a `source`. `entry.interrupt` is non-null ONLY while
      // a provider call is genuinely in flight (see the field's own doc) —
      // a leaf executing a tool between calls has it `null`, so this never
      // fires there (contra-assertion, tests/orchestration-steer-interrupt.
      // test.ts).
      const interrupt = entry.interrupt;
      if (interrupt !== null) {
        interrupt();
        return { queued: true, interrupted: true };
      }
      return { queued: true };
    }
    this.retainUnobserved(entry.failure);
    if (causal !== undefined) entry.causal = causal;
    // Idle/terminal: resurrect. status/result are left untouched here on
    // purpose — L7/ADR-T13-05 requires collect(wait:false) to keep
    // returning the stale prior result until the new turn actually settles.
    // Never capped: a resurrection starts a fresh turn, it does not grow
    // the pending inbox.
    entry.inFlight = true;
    entry.activity = entry.activity?.resume();
    const { promise, abortController } = this.runAndTrack(
      subId,
      { ...entry.originalConfig, prompt: text },
      entry.systemPrompt,
      entry.activity,
    );
    entry.promise = promise;
    entry.abortController = abortController;
    return { queued: false };
  }

  /** Drains this child's pending steer texts, merged into one
   * <system-reminder> message (contract L6) — empty when nothing is
   * pending. Intended to be threaded straight into the runner's own
   * drainMessages hook; also callable directly for inspection/testing. */
  public drainInboxFor(subId: string): readonly Readonly<Record<string, unknown>>[] {
    const entry = this.entries.get(subId);
    if (entry === undefined) return [];
    const pending = entry.inbox.splice(0, entry.inbox.length);
    return wrapSteerInbox(pending);
  }

  public async collect(subId: string, wait: boolean): Promise<CollectOutcome> {
    const entry = this.entries.get(subId);
    if (entry === undefined) return { kind: "not-found" };
    if (!wait) {
      if (entry.failure) this.propagate(entry.failure);
      // result === null means no turn has EVER settled yet — genuinely
      // pending, not merely stale. Once any turn has settled, a poll
      // returns that result even while a later resurrection is inFlight —
      // stale on purpose (L7), never "pending" again.
      if (entry.result === null) return { kind: "pending" };
      entry.resultActivity?.collect(false)?.();
      return { kind: "settled", result: entry.result };
    }
    const collected = entry.activity?.collect(entry.inFlight);
    const result = await entry.promise;
    if (result.status === "executor-failure") this.propagate(result);
    collected?.();
    return { kind: "settled", result };
  }

  public cancel(subId: string): boolean {
    const entry = this.entries.get(subId);
    if (entry === undefined || (!entry.inFlight && entry.failure)) return false;
    this.requestCancel(entry);
    return true;
  }

  private requestCancel(entry: SubSessionEntry): void {
    if (!entry.inFlight && entry.failure) return;
    if (entry.inFlight && !entry.abortController.signal.aborted) {
      entry.activity?.emit("cancel_requested");
    }
    entry.abortController.abort();
  }

  /**
   * Cooperatively interrupts every tracked child (the same AbortSignal
   * machinery as the parent's own Ctrl-C, checked between iterations AND —
   * ADR 0005, issue #518 — an abort of an upstream call already in
   * progress, torn down in flight rather than left to run to completion)
   * and blocks until every one actually settles: a child mid-stream when
   * `shutdown` fires settles quickly as `interrupted` with an estimated
   * partial usage instead of running the call to term, and a child that
   * would need another iteration terminates "interrupted" instead of
   * starting one. Mirrors the oracle's `shutdown(wait=True)` —
   * `shutdown(wait=False)` has no public surface in this commit (T15,
   * contract's own dívidas table).
   *
   * Any child that settles "error" or "interrupted" during the drain has
   * its cause logged via logOrchestrationFailure(home, ...) — the one
   * channel backing both assertion 41 (teardown interrupt cause) and
   * decision 14/ADR-T13-04 (uncollected child failure): shutdown does not
   * swallow failures, it just keeps them off the compared stdout/stderr
   * surface. `home` is passed in explicitly, never resolved here.
   */
  public async shutdown(home: string): Promise<void> {
    const children = [...this.entries.values()];
    for (const entry of children) this.requestCancel(entry);
    const prior = Array.from(this.displaced, (failure) => failure.cause);
    this.displaced.clear();
    await drainAll(
      children.map(async (entry) => {
        const result = await entry.promise;
        if (result.status === "executor-failure") this.propagate(result);
        if (result.status === "error" || result.status === "interrupted") {
          logOrchestrationFailure(home, {
            subId: entry.subId,
            status: result.status,
            output: result.output,
            errorKind: result.errorKind,
          });
        }
      }),
      prior,
    );
  }

  private propagate(failure: ExecutorFailure): never {
    failure.observed = true;
    this.displaced.delete(failure);
    throw failure.cause;
  }

  /** Só retenha a causa que a próxima remoção ou reabertura tornaria
   * inacessível. No limite, informe a mais antiga antes de aceitar trabalho. */
  private retainUnobserved(failure: ExecutorFailure | undefined): void {
    if (!failure || failure.observed) return;
    if (this.displaced.size >= this.options.maxSubsessions) {
      const oldest = this.displaced.values().next().value;
      if (oldest) this.propagate(oldest);
    }
    this.displaced.add(failure);
  }

  /** Runs one child turn through the concurrency gate and updates the
   * entry's publicly-observable status/result once it settles. Shared by
   * spawn() (the initial turn) and steer()'s idle/terminal resurrection
   * (a later turn on the same sub_id) — the only difference is which
   * config (fresh prompt vs. the original overrides plus the steer text)
   * is passed through. Looks the entry up by subId inside the settlement
   * callback (rather than closing over it directly) so it works both before
   * spawn() has inserted the entry yet and after steer() replaces it.
   * Creates a fresh AbortController per turn — cancel()/shutdown() are its
   * only triggers today, and (ADR 0005, issue #518) both now tear down a
   * call already in flight, not just the between-iterations check — and
   * hands the caller both so it can store the controller on the entry
   * alongside the promise it backs. */
  private runAndTrack(
    subId: string,
    config: SpawnConfig,
    systemPrompt: string,
    activity: Delegation | undefined,
  ): { readonly promise: Promise<TurnEnd>; readonly abortController: AbortController } {
    const abortController = new AbortController();
    const currentEntry = () => {
      const entry = this.entries.get(subId);
      return entry?.abortController === abortController ? entry : undefined;
    };
    const drainMessages = (): readonly Readonly<Record<string, unknown>>[] =>
      currentEntry()?.inFlight ? this.drainInboxFor(subId) : [];
    // Issue #520 (M16-S5, ADR 0005): looks the entry up by subId INSIDE
    // `arm`/the returned disarm (never closes over it directly) — same
    // reason the settlement callback below does, and the only way this
    // works both before spawn() has inserted the entry yet and after a
    // steer-driven resurrection replaces `promise`/`abortController` on the
    // SAME entry object. `disarm` clears `entry.interrupt` back to `null`
    // only when it is STILL the abort this particular `arm` call installed
    // — a later call's own `arm` (the next iteration's provider call)
    // always wins a race against an earlier call's `disarm` running late.
    const interrupts = {
      arm: (abort: () => void): (() => void) => {
        // Issue #569 (item 2): `fire`, not `abort` itself, is what gets
        // stored on the entry — nulling `entry.interrupt` BEFORE calling the
        // real `abort()` means a second `steer()` racing in between this
        // call firing and the runtime's own `finally` (`disarm`, below)
        // actually running sees the hook already cleared, never re-reads
        // the stale non-null reference and never reports `interrupted: true`
        // for a call that was already being torn down. `runtime.ts`'s own
        // `call.abort()` is idempotent (a second invocation is a no-op), so
        // this only fixes the SIGNAL steer() reports back, never double-
        // counts usage on the runtime side.
        const fire = (): void => {
          const current = this.entries.get(subId);
          if (current !== undefined && current.interrupt === fire) current.interrupt = null;
          abort();
        };
        const entry = currentEntry();
        if (entry?.inFlight) entry.interrupt = fire;
        return () => {
          const current = this.entries.get(subId);
          if (current !== undefined && current.interrupt === fire) current.interrupt = null;
        };
      },
    };
    const settle = (result: CollectResult): CollectResult => {
      const entry = currentEntry();
      if (entry === undefined) return result;
      // O uso é cumulativo. O resultado e os vínculos descrevem o último turno.
      const previous = entry.result;
      const accumulated: CollectResult =
        previous === null
          ? result
          : {
              ...result,
              tokensIn: previous.tokensIn + result.tokensIn,
              tokensOut: previous.tokensOut + result.tokensOut,
              cacheReadTokens: previous.cacheReadTokens + result.cacheReadTokens,
              cacheWriteTokens: previous.cacheWriteTokens + result.cacheWriteTokens,
              reasoningTokens: previous.reasoningTokens + result.reasoningTokens,
            };
      entry.failure = undefined;
      entry.status = accumulated.status;
      entry.result = accumulated;
      entry.resultActivity = activity;
      entry.inFlight = false;
      // Registre o término antes de a vaga passar ao próximo filho.
      if (result.status === "interrupted") activity?.emit("cancelled");
      if (result.status === "complete") activity?.emit("completed");
      if (result.status === "error") activity?.emit("failed");
      return accumulated;
    };
    const promise = this.gate.run<TurnEnd>(
      async () => {
        activity?.emit("admitted");
        activity?.emit("started");
        try {
          const result = await this.options.runChild(
            subId,
            config,
            systemPrompt,
            drainMessages,
            abortController.signal,
            interrupts,
            ...(activity ? ([activity.child] as const) : []),
          );
          return settle(result);
        } catch (error) {
          // A promessa interna resolve mesmo sem coletor. A fronteira pública
          // relança o motivo original, inclusive quando a coleta é tardia.
          const failure: ExecutorFailure = {
            status: "executor-failure",
            cause: error,
            observed: false,
          };
          const entry = currentEntry();
          if (entry) {
            entry.failure = failure;
            entry.status = "error";
            entry.interrupt = null;
            entry.inbox.splice(0);
            entry.inFlight = false;
          }
          activity?.emit("failed");
          return failure;
        }
      },
      {
        signal: abortController.signal,
        queued: () => {
          activity?.emit("queued");
        },
        cancelled: () => {
          // Uma reabertura futura não deve injetar instruções do turno cancelado.
          const entry = currentEntry();
          entry?.inbox.splice(0);
          return settle(cancelledBeforeDispatch(entry?.result ?? null));
        },
      },
    );
    return { promise, abortController };
  }

  /** "Running" for eviction purposes means inFlight, not the possibly-stale
   * status field — a resurrected child whose status still reads "complete"
   * (L7) must not be evicted while its new turn is actually in flight. */
  private evictOneTerminalIfOverCap(): void {
    if (this.entries.size < this.options.maxSubsessions) return;
    for (const id of this.insertionOrder) {
      const entry = this.entries.get(id);
      if (entry !== undefined && !entry.inFlight) {
        this.retainUnobserved(entry.failure);
        this.entries.delete(id);
        this.insertionOrder.splice(this.insertionOrder.indexOf(id), 1);
        return;
      }
    }
  }
}
