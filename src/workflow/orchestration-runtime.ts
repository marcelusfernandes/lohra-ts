import { childSession } from "../orchestration/child-session.js";
import { DeliveryAttempt } from "./delivery-write.js";
import { toolActivity } from "../tools/tool-activity.js";
import { observedFailure } from "../watch/call-failure.js";
import {
  declineWorkflowTool,
  failWorkflowPreparation,
  observeWorkflowTool,
  throughWorkflowSandbox,
} from "../watch/workflow-tool.js";
import type { WorkflowActivity, WorkflowScope } from "../watch/workflow-activity.js";
import { composeToolCapacity } from "../tools/capacity.js";
import {
  checkCapacity,
  isCapacityDeadline,
  type CapacityContext,
} from "../orchestration/capacity-action.js";
import { createHash } from "node:crypto";
import type {
  ChildToolDispatch,
  CollectOutcome,
  OrchestrationCore,
  SubSessionStatus,
} from "../orchestration/core.js";
import { createChildDispatch } from "../tools/child.js";
import type { RegistryDispatch } from "../tools/types.js";
import {
  CALL_TOOLS,
  callDeadlineMs,
  callSubId,
  classifyCallOutput,
  isCallTool,
  isOkEnvelope,
} from "./call-tools.js";
import { toolError } from "./sandbox.js";
import type {
  ArtifactRecord,
  CallToolRequest,
  CallToolResult,
  CausalContext,
  ChildCollectOptions,
  ChildResult,
  ChildRuntime,
  ChildSpawnRequest,
  LeafIdentity,
  LeafSandboxHandle,
  LeafSandboxInstallation,
  LeafToolDispatch,
  SteerOutcome,
} from "./runtime.js";

/** #463: a leaf's own write-file manifest is capped so a runaway leaf can
 * never grow it unbounded (invariant 3) — past this, a record is dropped
 * and counted in `ChildResult.artifactsDropped`, never silently. */
export const MAX_ARTIFACTS_PER_LEAF = 256;

/** Issue #518 (M16-S3, ADR 0005): the ceiling `cancel()` below waits for the
 * leaf's own settlement before giving up and returning anyway — strictly
 * less than `SHUTDOWN_SETTLE_TIMEOUT_MS` (`workflow/service.ts`, 5_000): a
 * single leaf's cancel is expected to settle far faster than a whole run's
 * shutdown drain, and never wants to eat into that larger budget. */
export const CANCEL_SETTLE_TIMEOUT_MS = 2_000;

/** Returns both the timeout promise AND a way to clear it — `cancel()` and
 * `collect()` (issue #521, M16-S6) below always clear it once `Promise.race`
 * settles, win or lose, so a leaf that settles well under the ceiling (the
 * common case) never leaves a live timer behind (Node would otherwise hold
 * the event loop open for it) — the same pattern `service.ts`'s own
 * `cancelAndSettle` already uses for its `SHUTDOWN_SETTLE_TIMEOUT_MS` race.
 * `unref()`'d (guarded — some fake-timer environments don't implement it,
 * mirroring `durability.ts`'s own `defaultTimer`) so a still-pending ceiling
 * never keeps the process alive on its own. */
function settleCeiling(ms: number): {
  readonly promise: Promise<void>;
  readonly clear: () => void;
} {
  let timer: ReturnType<typeof setTimeout>;
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    const unrefable = timer as unknown as { unref?: () => void };
    if (typeof unrefable.unref === "function") unrefable.unref();
  });
  return {
    promise,
    clear: () => {
      clearTimeout(timer);
    },
  };
}

/** Sentinel `collect()` below races the deadline against — never confused
 * with a real `CollectOutcome` (that union's `kind` is always one of
 * `"not-found"|"pending"|"settled"`, never this string). */
const TIMED_OUT = "timed-out" as const;

function childStatus(status: SubSessionStatus): "complete" | "cancelled" | "failed" {
  return status === "complete" ? "complete" : status === "interrupted" ? "cancelled" : "failed";
}

/** A frozen, independent copy of `causal` — never the caller's own object
 * reference, and never mutable after this returns (issue #422: `causalSnapshot`
 * must hand back a snapshot, not a handle the caller could go on mutating). */
function freezeCausalContext(causal: CausalContext): CausalContext {
  return Object.freeze({ ...causal, nodePath: Object.freeze([...causal.nodePath]) });
}

/**
 * Carries the real, async dispatch call a sandbox `wrap` (runtime.ts:52-61)
 * kicked off — see `adaptSandboxWrap` below. Never produced by anything
 * OTHER than that shim, so `readPending` never mistakes a real tool result
 * (always a plain string) for one of these.
 */
class PendingDispatch {
  public constructor(public readonly promise: Promise<string>) {}
}

function pendingToken(promise: Promise<string>): string {
  // The sandbox's own contract (LeafToolDispatch, runtime.ts:44) is
  // synchronous and returns `string`; this object never actually reaches
  // a caller as a string — see adaptSandboxWrap, which only ever compares
  // it by `instanceof` before it could be used as text.
  return new PendingDispatch(promise) as unknown as string;
}

function readPending(value: string): Promise<string> | undefined {
  const candidate = value as unknown;
  return candidate instanceof PendingDispatch ? candidate.promise : undefined;
}

/** How a `callTool` race ended — the dispatch settling, the dispatch
 * throwing, or the deadline winning. Never a thrown error: `callTool` turns
 * each into a `CallToolResult`. */
type CallRace =
  | { readonly kind: "settled"; readonly output: string }
  | { readonly kind: "threw"; readonly error: unknown }
  | { readonly kind: "timeout" };

/** #463: the write-file manifest's own parse — only for `name ===
 * "write_file"` (every other tool never pays this `JSON.parse`), and only
 * an `ok: true` envelope whose `path`/`bytes_written` are a string and a
 * finite number, exactly the shape `writeFileTool` produces
 * (src/tools/filesystem.ts:52-71). Anything else (a refusal string, a
 * malformed/`ok:false` envelope) is `null` — never thrown, never guessed. */
function writeFileArtifactOf(result: string): ArtifactRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const envelope = parsed as Readonly<Record<string, unknown>>;
  if (envelope.ok !== true) return null;
  const { path, bytes_written: bytesWritten } = envelope;
  return typeof path === "string" &&
    typeof bytesWritten === "number" &&
    Number.isFinite(bytesWritten)
    ? { path, bytes: bytesWritten }
    : null;
}

/**
 * Bridges the sandbox's synchronous `LeafToolDispatch` contract
 * (runtime.ts:44, `LeafSandboxInstallation.wrap`) to the child pool's real,
 * asynchronous dispatch (`ChildToolDispatch`, core.ts). Calls `wrap` exactly
 * ONCE — the same call frequency service.ts's own composition uses
 * (stretchToolDispatch/sandboxDispatch/taintWrap are all called once per
 * acquisition, then reused per call) — producing one persistent per-leaf
 * dispatcher.
 *
 * The `base` handed to `wrap` is synchronous only in SHAPE: instead of
 * returning the tool's real output, it starts the real async dispatch and
 * hands back an opaque `PendingDispatch` token (never a plain string, so it
 * can never collide with a real result). The async dispatcher this function
 * returns recognizes that token and awaits the real promise; anything else
 * `wrap` returns is a synchronous DENIAL that never called `base` at all —
 * per contract, a denial never reaches (and never needs to unwrap) a token.
 *
 * Issue #367: `subId` — unknown to `wrapDispatchFor` at RESOLVE time, since
 * `core.spawn` mints it — arrives here as a second argument instead, read by
 * `createChildRunner` once it is in scope and threaded straight through to
 * `installation.wrap`. After the real dispatch settles (never for a sync
 * denial — that path returns before `pending` exists), `onToolSettled` fires
 * with `ok` parsed from the tool envelope's own leading `{"ok":...` (never
 * the rest of the payload) — see `isOkEnvelope` (call-tools.ts).
 *
 * `onRefusal` (#246) is THIS leaf's own counting side channel: every
 * synchronous denial (never a `PendingDispatch`) fires it, keyed by `subId`.
 * A real tool call — even one that later reports its OWN failure — always
 * produced a token first, so it is never counted here; only a call the wrap
 * itself turned away before `base` ran is a sandbox refusal.
 *
 * `onArtifact` (#463) is the write-file manifest's own side channel: fires
 * AFTER the same real dispatch settles, only for `name === "write_file"`,
 * only when `writeFileArtifactOf` recognizes an `ok: true` envelope — never
 * for a synchronous denial (never reaches this leg at all) nor an `ok:
 * false` write.
 */
function adaptSandboxWrap(
  installation: LeafSandboxInstallation,
  onRefusal: (subId: string) => void,
  onArtifact: (subId: string, record: ArtifactRecord) => void,
): (base: ChildToolDispatch, subId: string, context?: CapacityContext) => RegistryDispatch {
  return (base, subId, context) => {
    const leaf: LeafIdentity = Object.freeze({ subId });
    const syncBase: LeafToolDispatch = (name, args) => {
      // Resolver caminhos e aplicar a política pode esgotar o prazo ou
      // invalidar a instalação. Revalide sem repetir o sandbox e seus efeitos.
      if (context) {
        try {
          checkCapacity(context);
        } catch (error) {
          const cancelled =
            context.signal && observedFailure(error, context.signal) === "cancelled";
          toolActivity(args)?.finish(cancelled ? "cancelled" : "refused");
          throw error;
        }
      }
      return pendingToken(base(name, args));
    };
    const wrapped = installation.wrap(syncBase, leaf);
    return async (name, args, local) => {
      const out = throughWorkflowSandbox(args, local, () => {
        const value = wrapped(name, args);
        if (readPending(value) === undefined) toolActivity(args)?.finish("refused");
        return value;
      });
      const pending = readPending(out);
      if (pending === undefined) {
        onRefusal(subId);
        return out;
      }
      const result = await pending;
      installation.onToolSettled?.(leaf, isOkEnvelope(result));
      if (name === "write_file") {
        const artifact = writeFileArtifactOf(result);
        if (artifact !== null) {
          const content = args.content;
          onArtifact(
            subId,
            typeof content === "string"
              ? { ...artifact, sha256: createHash("sha256").update(content).digest("hex") }
              : artifact,
          );
        }
      }
      return result;
    };
  };
}

/**
 * What a leaf gets when its run's acquisition has no live sandbox
 * installation — never runs a leaf's tool unsandboxed (CLAUDE.md invariant
 * 4). Reached only when `spawn` is called for a `causalContext.runId` that
 * was never installed, or whose installation has since been disposed —
 * both are programming errors in the caller (WorkflowService always installs
 * before a leaf can spawn, runtime.ts:75-84), so this is defense in depth,
 * not an expected path.
 */
const denyAllDispatch: RegistryDispatch = (name, args, local) => {
  throughWorkflowSandbox(args, local, () => toolActivity(args)?.finish("refused"));
  return Promise.resolve(
    toolError(`no leaf sandbox installed for this run — '${name}' denied fail-closed`),
  );
};

/**
 * Uses the same child pool as public orchestration tools for workflow
 * leaves, and additionally implements the leaf sandbox seam
 * (`ChildRuntime.installLeafSandbox`, runtime.ts:75-84) that
 * `WorkflowService.launchDurable` requires before any durable run's leaf can
 * spawn (service.ts:820-848).
 *
 * One installation lives per `runId` at a time, keyed by the acquisition's
 * `fence` — `dispose()` only clears the map entry when the fence it holds is
 * still the current one, so an OLDER acquisition's disposal (issued after a
 * newer one already took over) never removes the newer installation
 * (runtime.ts:64-66, "removes ONLY the installation it came from").
 *
 * `spawn` resolves the wrap for `request.causalContext.runId` ONCE, at spawn
 * time, and hands it to `OrchestrationCore` as `SpawnConfig.wrapDispatch` —
 * `core.ts`'s `steer()` resurrection reuses `entry.originalConfig` verbatim,
 * so a later steer-driven turn keeps the exact same wrap without this class
 * doing anything extra. A runId with no live installation gets
 * `denyAllDispatch`: the leaf still runs (spawn never blocks or throws), but
 * every one of its tool calls is denied before reaching the real dispatch —
 * fail-closed, never fail-open.
 */
export class OrchestrationChildRuntime implements ChildRuntime {
  private readonly installations = new Map<string, LeafSandboxInstallation>();
  /** Per-leaf refusal counters (#246), keyed by the leaf's own subId so
   * `collect` can read them back. `runId` rides along so `installLeafSandbox`'s
   * `dispose()` can sweep only the entries its OWN acquisition created —
   * bounded by one stretch's leaves, same lifetime as `installations`. */
  private readonly refusalCounts = new Map<
    string,
    { readonly runId: string; readonly box: { count: number } }
  >();
  /** Live leaves' causal identity (issue #422), keyed by subId — read back
   * by `causalSnapshot` so a supervision tool can resolve `node_id ->
   * sub_id` (S3). Populated EAGERLY at spawn (every leaf gets an entry, not
   * just ones that ever get steered/refused) and swept by the SAME `dispose`
   * that clears `refusalCounts` above, so its lifetime matches: bounded by
   * one stretch's leaves under a durable install, but — like
   * `refusalCounts` — never swept at all for a run that never had a leaf
   * sandbox installed (the ephemeral, no-store path, #101). That leaf pool
   * is itself bounded by `OrchestrationCore`'s own `maxSubsessions`
   * eviction, so this never grows past what the registry already allows. */
  private readonly deliveries = new Map<string, DeliveryAttempt>();
  private readonly causalContexts = new Map<string, CausalContext>();
  /** Per-leaf write-file manifest (#463), same lifetime and sweep as
   * `refusalCounts` above — bounded by `MAX_ARTIFACTS_PER_LEAF` per leaf,
   * itself bounded by `installations`' own one-stretch scope. */
  private readonly artifactsBySub = new Map<
    string,
    { readonly runId: string; readonly list: ArtifactRecord[]; dropped: number }
  >();

  public constructor(
    private readonly core: OrchestrationCore,
    private readonly baseDispatch?: RegistryDispatch,
    private readonly capacity?: CapacityContext,
    private readonly activity?: WorkflowActivity,
  ) {}

  /**
   * Issue #978 (épico #976 §6): one read-only tool call WITHOUT a model,
   * through exactly the composition a leaf's call gets in
   * `createChildRunner` — `wrapDispatchFor(runId)(createChildDispatch(base),
   * subId)` — so the sandbox (`fs_allow`/`egress_allow`), the taint and the
   * stretch's fence judge it, never a parallel path beside them. The
   * installation consulted is the run's CURRENT one, resolved now (a retired
   * stretch is denied by its own wrap; a run with none, by `denyAllDispatch`).
   *
   * Order is fixed and every step is fail-closed: (1) a name outside
   * `CALL_TOOLS` is denied before anything is resolved or dispatched; (2) a
   * runtime built without `baseDispatch` answers a named `error`; (3) the
   * composed dispatch runs under a deadline of at most 120 s. `reached` —
   * whether the REAL base was called — is what tells a denial from a tool's
   * own failure; it is spied on the innermost dispatch, so a refusal by
   * `createChildDispatch` counts as a denial too.
   *
   * Never throws. A dispatch that outlives the deadline is left to finish on
   * its own (nothing here can abort it) and its late outcome is dropped: the
   * verdict, `timeout`, was already reported with its cause. The timer is
   * cleared whichever way the race ends. `args` are frozen into a copy, so
   * the object the sandbox checked is the object dispatched.
   */
  public async callTool(request: CallToolRequest): Promise<CallToolResult> {
    const { name } = request;
    const scope = this.activity?.call(request.causalContext);
    if (!isCallTool(name)) {
      declineWorkflowTool(scope, "refused");
      return {
        status: "denied",
        output: toolError(
          `'${name}' cannot be called without a model (allowed: ${CALL_TOOLS.join(", ")})`,
        ),
      };
    }
    const base = this.baseDispatch;
    if (base === undefined) {
      declineWorkflowTool(scope, "failed");
      return {
        status: "error",
        output: toolError(
          `this runtime has no baseDispatch — '${name}' cannot be called without a model`,
        ),
      };
    }
    const subId = callSubId(request.causalContext);
    const reached = { value: false };
    const spiedBase = composeToolCapacity(base, (raw) =>
      createChildDispatch((toolName, toolArgs, kwargs) => {
        reached.value = true;
        return raw(toolName, toolArgs, kwargs);
      }),
    );
    // Inside the async function so that an installation whose `wrap` throws
    // while it is being composed lands in `threw` below, like a dispatch that
    // throws — the port never throws.
    const deadlineMs = callDeadlineMs(request.timeoutSeconds);
    const deadlineAt = Date.now() + deadlineMs;
    const waiting = new AbortController();
    const run = async (): Promise<string> => {
      let dispatch: ChildToolDispatch;
      let args: CallToolRequest["args"];
      try {
        dispatch = this.wrapDispatchFor(request.causalContext.runId, {
          signal: waiting.signal,
          deadlineMs: deadlineAt,
        })(spiedBase, subId, scope);
        args = Object.freeze({ ...request.args });
      } catch (error) {
        failWorkflowPreparation(scope, waiting.signal);
        throw error;
      }
      // A partir daqui observeWorkflowTool já responde pelo ciclo inteiro.
      return await dispatch(name, args);
    };
    const deadline = settleCeiling(deadlineMs);
    try {
      const raced = await Promise.race([
        run().then(
          (output): CallRace => ({ kind: "settled", output }),
          (error: unknown): CallRace => ({ kind: "threw", error }),
        ),
        deadline.promise.then((): CallRace => ({ kind: "timeout" })),
      ]);
      if (
        raced.kind === "timeout" ||
        (raced.kind === "threw" && isCapacityDeadline(raced.error) && Date.now() >= deadlineAt)
      ) {
        waiting.abort();
        return {
          status: "timeout",
          output: toolError(`'${name}' did not finish within ${String(deadlineMs / 1000)} s`),
        };
      }
      if (raced.kind === "threw") {
        const detail = raced.error instanceof Error ? raced.error.message : String(raced.error);
        return { status: "error", output: toolError(`'${name}' failed: ${detail}`) };
      }
      return classifyCallOutput(reached.value, raced.output);
    } finally {
      deadline.clear();
      // A synchronous denial counts a "refusal" under this call's synthetic id
      // (`adaptSandboxWrap`). That counter is a leaf's; nothing reads it for a
      // call, and left behind it would grow by one entry per denied call.
      this.refusalCounts.delete(subId);
    }
  }

  public installLeafSandbox(installation: LeafSandboxInstallation): LeafSandboxHandle {
    this.installations.set(installation.runId, installation);
    return {
      dispose: () => {
        const current = this.installations.get(installation.runId);
        if (current !== undefined && current.fence === installation.fence) {
          this.installations.delete(installation.runId);
          for (const [subId, entry] of this.refusalCounts) {
            if (entry.runId === installation.runId) this.refusalCounts.delete(subId);
          }
          for (const [subId, causal] of this.causalContexts) {
            if (causal.runId === installation.runId) {
              this.causalContexts.delete(subId);
              this.deliveries.delete(subId);
              this.activity?.dispose(subId);
            }
          }
          for (const [subId, entry] of this.artifactsBySub) {
            if (entry.runId === installation.runId) this.artifactsBySub.delete(subId);
          }
        }
      },
    };
  }

  private wrapDispatchFor(
    runId: string,
    guard?: { signal: AbortSignal; deadlineMs: number },
  ): (base: ChildToolDispatch, subId: string, scope?: WorkflowScope) => ChildToolDispatch {
    const installation = this.installations.get(runId);
    if (installation === undefined)
      return (_, _id, scope) => observeWorkflowTool(scope, denyAllDispatch, guard?.signal);
    const sandbox = adaptSandboxWrap(
      installation,
      (subId) => {
        this.recordRefusal(runId, subId);
      },
      (subId, record) => {
        this.recordArtifact(runId, subId, record);
      },
    );
    return (base, subId, scope) => {
      let signal = guard?.signal;
      const dispatch = composeToolCapacity(
        base,
        (raw, context) => {
          signal = context?.signal ?? signal;
          return sandbox(raw, subId, context);
        },
        this.capacity,
        {
          ...guard,
          canStart: () => this.installations.get(runId) === installation,
        },
      );
      return observeWorkflowTool(scope, dispatch, signal);
    };
  }

  /** Lazily creates this leaf's counter on its FIRST refusal — `subId` is
   * only known once `core.spawn` mints it and hands it to the dispatcher
   * (issue #367), so there is no earlier point to pre-create the box. A
   * leaf with zero refusals never gets an entry; `collect` below defaults
   * an absent entry to 0, so that is indistinguishable from "not counted
   * yet" and both read 0. */
  private recordRefusal(runId: string, subId: string): void {
    let entry = this.refusalCounts.get(subId);
    if (entry === undefined) {
      entry = { runId, box: { count: 0 } };
      this.refusalCounts.set(subId, entry);
    }
    entry.box.count += 1;
  }

  /** Lazily creates this leaf's manifest on its FIRST recorded write —
   * molded on `recordRefusal` above. Past `MAX_ARTIFACTS_PER_LEAF`, the
   * record is dropped and counted instead of growing the list unbounded
   * (invariant 3, #463). */
  private recordArtifact(runId: string, subId: string, record: ArtifactRecord): void {
    let entry = this.artifactsBySub.get(subId);
    if (entry === undefined) {
      entry = { runId, list: [], dropped: 0 };
      this.artifactsBySub.set(subId, entry);
    }
    if (entry.list.length >= MAX_ARTIFACTS_PER_LEAF) entry.dropped += 1;
    else entry.list.push(record);
  }

  public get deliverySession(): string | undefined {
    return childSession(this.core);
  }

  public spawn(request: ChildSpawnRequest): string {
    const { runId, nodePath, role, itemIndex, stageIndex } = request.causalContext;
    const wrap = this.wrapDispatchFor(runId);
    const installation = this.installations.get(runId);
    const onTextDelivered = installation?.onTextDelivered;
    const delivery = request.delivery && new DeliveryAttempt(request.delivery);
    const wrapDispatch = (base: ChildToolDispatch, id: string): ChildToolDispatch => {
      const dispatch = wrap(
        base,
        id,
        this.activity?.child({ workflowSandbox: true, wrapDispatch }, id),
      );
      return delivery?.wrap(dispatch, id) ?? dispatch;
    };
    const subId = this.core.spawn({
      workflowSandbox: true,
      // A respawn gets a fresh subId. Keep the logical position stable across attempts.
      traceNode: {
        key: JSON.stringify([runId, nodePath, role, itemIndex, stageIndex]),
        reviewer: ["gate.reviewer", "judge.review", "verify.skeptic"].includes(role),
      },
      prompt: request.prompt,
      ...(request.provider === undefined ? {} : { provider: request.provider }),
      ...(request.model === undefined ? {} : { model: request.model }),
      ...(request.effort === undefined ? {} : { effort: request.effort }),
      ...(request.maxIterations === undefined ? {} : { maxIterations: request.maxIterations }),
      ...(request.toolLess === true ? { toolLess: true } : {}),
      // Issue #578: the ONLY hop `forcedTool` was silently dropped at —
      // `ChildSpawnRequest` already carried it (runtime.ts:20), and
      // `child-runner.ts` already reads `SpawnConfig.forcedTool` once this
      // spread includes it. Same optional-passthrough shape as every field
      // above.
      ...(request.forcedTool === undefined ? {} : { forcedTool: request.forcedTool }),
      wrapDispatch,
      ...(onTextDelivered === undefined
        ? {}
        : {
            onTextDelivered: () => {
              if (this.installations.get(runId) === installation) onTextDelivered();
            },
          }),
    }).subId;
    const causal = freezeCausalContext(request.causalContext);
    this.causalContexts.set(subId, causal);
    if (delivery) this.deliveries.set(subId, delivery);
    this.activity?.spawn(causal, subId, wrapDispatch);
    return subId;
  }

  /** A frozen copy of the leaf's causal identity, or null once it is
   * unknown (never spawned here, or already swept by `dispose`) — issue
   * #422. Never the object `spawn` was originally called with (see
   * `freezeCausalContext`). */
  public causalSnapshot(id: string): CausalContext | null {
    return this.causalContexts.get(id) ?? null;
  }

  /**
   * Issue #521 (M16-S6, ADR 0005): a leaf stuck mid-stream past
   * `options.timeoutSeconds` must come back as `{status: "running"}` — the
   * exact shape `engine.ts:273` already treats as a timeout and reacts to
   * by calling `cancel()` itself — WITHOUT this runtime cancelling anything
   * on its own. `deadlineMs` is `undefined` (never starts a timer) for
   * zero, negative, non-finite (a fake's `Infinity` would otherwise fire
   * `setTimeout` on the very next tick — Node clamps delays past the int32
   * range) or absent `timeoutSeconds` — every existing fake and `wait:
   * false` caller races nothing and behaves byte-for-byte as before this
   * issue.
   */
  public async collect(id: string, options: ChildCollectOptions): Promise<ChildResult> {
    const leaf = this.activity?.attempt(id);
    leaf?.collect(options.wait);
    const result = (outcome: CollectOutcome) => {
      const value = this.resultFrom(id, outcome);
      if (value.status !== "running") {
        if (options.wait) this.deliveries.get(id)?.confirm(id, value);
        leaf?.settle(options.wait, value.status);
      }
      return value;
    };
    const deadlineMs =
      Number.isFinite(options.timeoutSeconds) && options.timeoutSeconds > 0
        ? Math.min(options.timeoutSeconds * 1000, 2_147_483_647)
        : undefined;
    const ceiling = deadlineMs === undefined ? undefined : settleCeiling(deadlineMs);
    try {
      if (!ceiling) return result(await this.core.collect(id, options.wait));
      const raced = await Promise.race([
        this.core.collect(id, options.wait),
        ceiling.promise.then((): typeof TIMED_OUT => TIMED_OUT),
      ]);
      return raced === TIMED_OUT ? { status: "running", output: null } : result(raced);
    } catch (error) {
      leaf?.settle(options.wait, "failed");
      throw error;
    } finally {
      // Cleared whichever way the race settles — a leaf that collects well
      // under the deadline (the common case) never leaves a live timer
      // behind.
      ceiling?.clear();
    }
  }

  /** The real (non-timeout) `collect()` outcome, translated into a
   * `ChildResult` — split out of `collect` above so the deadline race
   * (issue #521) has one shared landing spot for BOTH of its winners: the
   * real outcome and nothing else, never the timeout sentinel. */
  private resultFrom(id: string, outcome: CollectOutcome): ChildResult {
    if (outcome.kind === "not-found") {
      return { status: "failed", output: "no such workflow child" };
    }
    if (outcome.kind === "pending") return { status: "running", output: null };
    const result = outcome.result;
    const deliveryWrite = this.deliveries.get(id)?.write;
    return {
      ...(deliveryWrite && { deliveryWrite }),
      status: childStatus(result.status),
      output: result.output,
      usage: {
        inputTokens: result.tokensIn,
        outputTokens: result.tokensOut,
        cacheReadTokens: result.cacheReadTokens,
        cacheWriteTokens: result.cacheWriteTokens,
        reasoningTokens: result.reasoningTokens,
      },
      provider: result.provider,
      model: result.model,
      retryAfter: result.retryAfter,
      errorKind: result.errorKind,
      usageUncertain: result.usageUncertain === true,
      ...(result.partial === true ? { partial: true } : {}),
      // Issue #578: absent/empty stays absent (never `[]`) — a leaf that
      // never called a tool keeps every `ChildResult` fixture from before
      // this issue byte-identical, matching `artifactFieldsOf`'s own
      // absence convention just below.
      ...(result.toolCalls !== undefined && result.toolCalls.length > 0
        ? { toolCalls: result.toolCalls }
        : {}),
      sandboxRefusals: this.refusalCounts.get(id)?.box.count ?? 0,
      ...this.artifactFieldsOf(id),
    };
  }

  /** `artifacts`/`artifactsDropped` (#463) — both ABSENT (never `[]`/`0`)
   * when this leaf never recorded a write, so a `ChildResult` fake from
   * before this issue stays byte-identical to what `collect` returns here. */
  private artifactFieldsOf(id: string): Pick<ChildResult, "artifacts" | "artifactsDropped"> {
    const entry = this.artifactsBySub.get(id);
    if (entry === undefined) return {};
    return {
      ...(entry.list.length === 0 ? {} : { artifacts: [...entry.list] }),
      ...(entry.dropped === 0 ? {} : { artifactsDropped: entry.dropped }),
    };
  }

  /**
   * Forwards `causal` straight to `core.steer` (issue #422). `steer` itself
   * stays real `void` (the port, `runtime.ts`) — a union that merely
   * CONTAINS `void` does not get TypeScript's void-return leniency
   * (confirmed empirically; this is what sank the earlier attempt, issue
   * #424 2ª emenda, at widening `steer`'s own declared return instead of
   * adding a new member). `core.steer`'s real outcome — issue #424's
   * original motivation, "a refused steer must never come back as a
   * nominal success" (invariant 2) — is reported through `steerOutcome`
   * below instead (issue #450), which `AuditedChildRuntime`
   * (audit-runtime.ts) and `workflow_steer` (steer-tool.ts) now read
   * directly, typed, no cast.
   */
  public steer(id: string, prompt: string, causal?: CausalContext): void {
    this.steerOutcome(id, prompt, causal);
  }

  /** Issue #450: the typed counterpart of `steer` above — `core.steer`'s
   * own return, forwarded verbatim (structurally identical to
   * `SteerOutcome | null`, `runtime.ts`). The one caller that needs the
   * real outcome (`AuditedChildRuntime`, then `workflow_steer`) calls this
   * instead of `steer`; `steer` itself calls this and discards the result,
   * so both paths run the SAME `core.steer` invocation, never twice. */
  public steerOutcome(id: string, prompt: string, causal?: CausalContext): SteerOutcome | null {
    const outcome = this.core.steer(id, prompt, causal);
    this.activity?.steer(id, outcome, causal);
    return outcome;
  }

  /**
   * Issue #518 (M16-S3, ADR 0005): aborts the leaf's own controller (never
   * blocking on that call itself — `core.cancel` stays synchronous) and
   * then WAITS for the leaf to actually settle, up to `CANCEL_SETTLE_TIMEOUT_MS`
   * — so `AuditedChildRuntime.cancel` (audit-runtime.ts), which awaits this,
   * can probe `collect(id, {wait:false, ...})` right after and find a real,
   * settled `ChildResult` (partial usage included) instead of racing a leaf
   * that is still tearing down. Never waits past the ceiling: a leaf that
   * genuinely doesn't settle in time (a hung dispatch, not this issue's
   * concern) still returns, same as before this issue — just with an upper
   * bound on how long a caller waits for the (best-effort) settlement.
   */
  public async cancel(id: string): Promise<void> {
    const leaf = this.activity?.attempt(id);
    leaf?.emit("cancel_requested");
    this.core.cancel(id);
    const ceiling = settleCeiling(CANCEL_SETTLE_TIMEOUT_MS);
    try {
      const settled =
        // O teto só limita a espera. Apenas a conclusão real confirma o desfecho.
        await Promise.race([this.core.collect(id, true), ceiling.promise]);
      if (leaf && settled?.kind === "settled")
        leaf.settle(true, childStatus(settled.result.status));
    } catch (error) {
      leaf?.settle(true, "failed");
      throw error;
    } finally {
      // Cleared whichever way the race settles — the common case (the leaf
      // settles well under the ceiling) never leaves a live timer behind.
      ceiling.clear();
    }
  }
}
