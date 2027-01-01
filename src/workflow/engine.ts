import { randomUUID } from "node:crypto";

import { usage } from "../pricing/usage.js";
import type { Usage } from "../pricing/types.js";
import { foldNestedCounters, RunResult, addUsageToResult } from "./accounting.js";
import { Budget, FanoutRejected, TokenBudgetExhausted } from "./budget.js";
import { cellHash, MemoryWorkflowCache, type WorkflowCache } from "./cache.js";
import {
  CACHE_MISS,
  EMPTY_OUTPUT_CORRECTION,
  GATE_VERDICT_SCHEMA,
  JUDGE_SCORE_SCHEMA,
  LEAF_TIMEOUT_SECONDS,
  MAX_WORKFLOW_DEPTH,
  PIPELINE_TIMEOUT_SECONDS,
  type LeafExecution,
  type RunControl,
  type Strategy,
  type WorkflowEngineOptions,
  type WorkflowEvent,
  type WorkflowLoader,
  VERIFY_SCHEMA,
} from "./engine-contract.js";
import {
  asRecord,
  buildCausalContext,
  clampInteger,
  collectBranchWithRetries,
  combine,
  debitLeaf,
  extractForcedOutput,
  isDryRound,
  nonCompleteFirstCollectResult,
  nonEmpty,
  recollectLeafTimeout,
  recordGroupReplayCost,
  renderValue,
  resolveNodeSchema,
  resultUsage,
  routingIdentity,
  scopedCheckpointId as scoped,
  sealPipelineRatio,
  siblingAnswers,
  stopForBudget,
  stoppedByControl,
  strictResolve,
  timeoutLeafResult,
  verifyPrompt,
} from "./engine-utils.js";
import { resolveLeafRequestOptions } from "./engine-leaf-request.js";
import { idleRunControl } from "./engine-options.js";
import { FLOW_STRATEGIES, type FlowDeps, type FlowStrategy } from "./flow-strategies.js";
import { topologicalOrder } from "./graph.js";
import { leafFailure } from "./leaf-diagnostics.js";
import { ROUTE_FAULT_REASON, sealRunStatus, type RouteLesson } from "./route-faults.js";
import { overrideNestedSpec } from "./route-override.js";
import { gateCellParts, loopBodyCellParts, makeBodyLeafRunner } from "./leaf-options.js";
import { MAX_GATE_ATTEMPTS, MAX_NODE_RETRIES } from "./nodes.js";
import {
  correctionPrompt,
  isEmptyOutput,
  MAX_VALIDATION_RETRIES,
  parseAndValidate,
} from "./output-validation.js";
import { ProgressTracker, type ProgressSnapshot } from "./progress.js";
import { BoundedPool } from "./pool.js";
import type { CausalContext, ChildResult, ChildRuntime } from "./runtime.js";
import { validateSpec } from "./schema.js";
import type { TierMap } from "./tiers.js";
import { Node, ValidationError, type WorkflowSpec } from "./types.js";
export class WorkflowEngine {
  readonly budget: Budget;
  readonly runId: string;
  readonly segmentId: string;
  readonly depth: number;
  private readonly runtime: ChildRuntime;
  private readonly deliveryContext: WorkflowEngineOptions["deliveryContext"];
  private priorReceipts: Readonly<Record<string, string>>;
  private readonly pool: BoundedPool;
  private readonly control: RunControl;
  private readonly cache: WorkflowCache;
  private readonly loader: WorkflowLoader | undefined;
  private readonly onEvent: ((event: WorkflowEvent) => void) | undefined;
  private readonly logError: (...args: unknown[]) => void;
  private readonly checkpointAnswers: Readonly<Record<string, unknown>>;
  private readonly nodeScope: readonly string[];
  private readonly pipelineTimeoutSeconds: number;
  private readonly tiers: TierMap;
  private readonly routeOverride: WorkflowEngineOptions["routeOverride"];
  private readonly strategies = new Map<string, Strategy>();
  private readonly progressTracker = new ProgressTracker();
  private result = new RunResult();
  private schemas: Readonly<Record<string, unknown>> = {};
  private currentNode = "?";
  private specIdentity: readonly unknown[] = ["workflow", null];
  private nestedAnswers: Readonly<Record<string, unknown>> = Object.freeze({});
  private readonly activeLeaves = new Set<string>();
  private accounted = new Set<string>();
  private leafCosts = new Map<string, Usage>();

  constructor(options: WorkflowEngineOptions) {
    this.runtime = options.runtime;
    this.deliveryContext = options.deliveryContext;
    this.priorReceipts = options.priorReceipts ?? {};
    this.budget = options.budget ?? new Budget();
    this.pool = options.pool ?? new BoundedPool(this.budget.poolWidth);
    this.control = options.control ?? idleRunControl();
    this.cache = options.cache ?? new MemoryWorkflowCache();
    this.loader = options.loader;
    this.runId = options.runId ?? randomUUID().replaceAll("-", "");
    this.segmentId = options.segmentId ?? randomUUID().replaceAll("-", "");
    this.depth = options.depth ?? 0;
    this.nodeScope = Object.freeze([...(options.nodeScope ?? [])]);
    this.checkpointAnswers = Object.freeze({ ...(options.checkpointAnswers ?? {}) });
    this.pipelineTimeoutSeconds = options.pipelineTimeoutSeconds ?? PIPELINE_TIMEOUT_SECONDS;
    this.tiers = options.tiers ?? {};
    this.routeOverride = options.routeOverride;
    this.onEvent = options.onEvent;
    this.logError = options.logError ?? console.error;
    this.installStrategies();
  }

  private installStrategies(): void {
    this.strategies.set("agent", (engine, node, context) => engine.runAgent(node, context));
    this.strategies.set("parallel", (engine, node, context) => engine.runParallel(node, context));
    this.strategies.set("pipeline", (engine, node, context) => engine.runPipeline(node, context));
    this.strategies.set("verify", (engine, node, context) => engine.runVerify(node, context));
    this.strategies.set("judge_panel", (engine, node, context) =>
      engine.runJudgePanel(node, context),
    );
    this.strategies.set("loop_until_dry", (engine, node, context) => engine.runLoop(node, context));
    this.strategies.set("workflow", (engine, node, context) => engine.runNested(node, context));
    this.strategies.set("gate", (engine, node, context) => engine.runGate(node, context));
    for (const [type, strategy] of Object.entries(FLOW_STRATEGIES))
      this.installFlow(type, strategy);
  }

  private installFlow(type: string, strategy: FlowStrategy): void {
    this.strategies.set(type, (engine, node, context) =>
      strategy(engine.flowDeps(), node, context),
    );
  }

  setStrategyForTest(type: string, strategy: Strategy): void {
    this.strategies.set(type, strategy);
  }

  setFlowStrategyForTest(type: string, strategy: FlowStrategy): void {
    this.installFlow(type, strategy);
  }

  private flowDeps(): FlowDeps {
    const { runId, nodeScope, runtime, budget, control, result, tiers, cache } = this;
    const execution = { runId, nodeScope, runtime, budget, control, result, tiers, cache };
    return Object.freeze({
      ...execution,
      checkpointAnswers: this.checkpointAnswers,
      collectLeaf: this.collectLeaf.bind(this),
      causal: this.causal.bind(this),
      cell: this.cell,
      cacheGet: this.cacheGet.bind(this),
      cachePut: this.cachePut.bind(this),
      schemaOf: this.schemaOf,
      pause: this.pause.bind(this),
      recordFault: this.recordFault.bind(this),
      noteItems: this.noteItems.bind(this),
    });
  }

  progress(): ProgressSnapshot {
    return this.progressTracker.snapshot();
  }

  cancel(): void {
    this.control.cancelled = true;
    this.cancelActiveLeaves();
  }

  readonly activeLeafCount = (): number => this.activeLeaves.size;

  requestPause(): void {
    this.pause("user_requested", "run paused at the operator's request");
  }
  /** A leaf died because the provider is out of quota (WF-1): latch once, one fault with retry_after, and cancel the leaves still in flight. */
  noteQuotaExhausted(nodeId: string, retryAfter: number | null): void {
    if (this.control.paused || this.control.cancelled) return;
    const hint = retryAfter !== null ? `${String(Math.trunc(retryAfter))}s` : "none";
    // The payload rides INTO pause (assign then call, not the reverse) — the reverse order overwrote it with null and every quota pause silently fell back to the backoff curve.
    this.pause(
      "quota_exhausted",
      `quota exhausted at '${nodeId}' (retry_after=${hint})`,
      retryAfter === null ? null : { retry_after: retryAfter },
    );
    this.cancelActiveLeaves();
  }
  /** Same latch-once-and-cancel mechanism as `noteQuotaExhausted`, for a leaf that refused the ROUTE itself (#426) — a structured lesson rides in instead of a retry hint. */
  noteRouteFault(nodeId: string, lesson: RouteLesson): void {
    if (this.control.paused || this.control.cancelled) return;
    this.pause(ROUTE_FAULT_REASON, `route fault '${nodeId}' (${lesson.error_kind})`, { ...lesson });
    this.cancelActiveLeaves();
  }
  private cancelActiveLeaves(): void {
    for (const id of this.activeLeaves) void Promise.resolve().then(() => this.runtime.cancel(id));
  }

  private emit(event: WorkflowEvent): void {
    try {
      this.onEvent?.(Object.freeze({ ...event }));
    } catch (error) {
      this.logError("workflow: live event failed", error);
    }
  }

  recordFault(message: string): void {
    this.result.faults.push(message);
    this.emit({ kind: "fault", nodeId: this.currentNode, text: message });
  }

  private noteItems(nodeId: string, done: number, total: number): void {
    this.progressTracker.noteItems(nodeId, done, total);
    this.emit({ kind: "items", nodeId, done, total });
  }

  private pause(
    reason: string,
    message: string,
    payload: Readonly<Record<string, unknown>> | null = null,
  ): void {
    if (this.control.paused) return;
    this.control.paused = true;
    this.control.pauseReason = reason;
    this.control.pausePayload = payload;
    this.result.pauseFault = message;
    this.recordFault(message);
  }

  private gateTokens(): void {
    if (!this.budget.tokensExhausted) return;
    const message = `token budget exhausted: spent ${String(this.budget.tokensSpent)} of ${String(this.budget.tokenBudget)} tokens`;
    this.pause("token_budget_exhausted", message);
    throw new TokenBudgetExhausted(message);
  }

  private gateFanout(width: number, measuredOnly = false): void {
    this.budget.checkFanout(width);
    const affordable = this.budget.affordableLeaves(measuredOnly);
    if (affordable === null || width <= affordable) return;
    const message = `${this.currentNode}: fan-out of ${String(width)} exceeds affordable leaves ${String(affordable)} — token budget exhausted`;
    this.pause("token_budget_exhausted", message, this.budget.exhaustionPayload());
    throw new TokenBudgetExhausted(message);
  }

  private causal(
    role: string,
    cellId: string,
    extra: { itemIndex?: number; stageIndex?: number; attempt?: number } = {},
  ): CausalContext {
    const path = [...this.nodeScope, this.currentNode];
    return buildCausalContext(this.runId, this.segmentId, path, cellId, role, extra);
  }

  private async collectLeaf(
    node: Node,
    prompt: string,
    validationSchema: Readonly<Record<string, unknown>> | null,
    options: Parameters<FlowDeps["collectLeaf"]>[3],
  ): Promise<LeafExecution> {
    const release = await this.pool.acquire();
    let id: string | null = null;
    try {
      if (stoppedByControl(this.control, options.aborted))
        return { output: null, usage: usage(), complete: false };
      this.gateTokens();
      this.gateFanout(1, true);
      const { routing, schema, spawn } = resolveLeafRequestOptions(
        node,
        this.tiers,
        validationSchema,
        options,
        this.schemas,
      );
      const forced = spawn.forcedTool !== undefined;
      const causalContext = this.causal(options.role, options.cellId, options);
      const request = {
        prompt,
        causalContext,
        ...this.result.delivery.children?.start(causalContext),
        ...routing,
        ...spawn,
      };
      id = await this.runtime.spawn(request);
      this.activeLeaves.add(id);
      this.budget.charge();
      const timeout =
        typeof node.fields.timeout === "number" ? node.fields.timeout : LEAF_TIMEOUT_SECONDS;
      let collected = await this.runtime.collect(id, { wait: true, timeoutSeconds: timeout });
      if (collected.status === "running") {
        await this.runtime.cancel(id);
        this.recordFault(
          `${node.id}: leaf timeout after ${String(Math.trunc(timeout))}s (cancelled)`,
        );
        return timeoutLeafResult(this.account.bind(this), node.id, id, collected);
      }
      let total = resultUsage(collected);
      if (collected.status !== "complete") {
        return nonCompleteFirstCollectResult(
          this,
          this.account.bind(this),
          node.id,
          routing,
          id,
          collected,
          total,
        );
      }
      const { output: forcedOutput, usedFallback } = extractForcedOutput(collected, forced);
      let output = forcedOutput;
      if (schema !== null && output !== null) {
        for (let attempt = 0; attempt <= MAX_VALIDATION_RETRIES; attempt += 1) {
          const parsed = parseAndValidate(output, schema);
          if (parsed.ok) {
            output = parsed.value;
            break;
          }
          if (attempt === MAX_VALIDATION_RETRIES) {
            this.account(node.id, id, collected);
            this.recordFault(`${node.id}: schema not satisfied after retries: ${parsed.error}`);
            return { output: null, usage: total, complete: false };
          }
          this.result.validationRetries += 1;
          this.result.delivery.children?.correction(node.id, collected);
          await this.runtime.steer(
            id,
            correctionPrompt(schema, parsed.error),
            this.causal(options.role, options.cellId, { ...options, attempt: attempt + 1 }),
          );
          collected = await this.runtime.collect(id, { wait: true, timeoutSeconds: timeout });
          // collect() reports the aggregate usage; only the terminal snapshot is charged.
          total = resultUsage(collected);
          if (collected.status === "running")
            return await recollectLeafTimeout(
              this.runtime.cancel.bind(this.runtime),
              this.recordFault.bind(this),
              this.account.bind(this),
              node.id,
              id,
              timeout,
              collected,
            );
          if (collected.status !== "complete") {
            this.account(node.id, id, collected);
            this.recordFault(leafFailure(node.id, collected));
            return { output: null, usage: total, complete: false };
          }
          output = extractForcedOutput(collected, forced).output; // #602: usedFallback keeps the 1st reading.
        }
      }
      if (usedFallback) this.result.forcingFallbacks += 1;
      this.account(node.id, id, collected);
      if (options.role === "agent" && nonEmpty(output))
        this.result.delivery.record(node.id, options.cellId, collected);
      return { output, usage: total, complete: true };
    } finally {
      if (id !== null) this.activeLeaves.delete(id);
      release();
    }
  }
  private account(nodeId: string, id: string, collected: ChildResult): void {
    if (this.accounted.has(id)) return;
    this.accounted.add(id);
    this.result.delivery.children?.settle(nodeId, id, collected);
    const uncertain = collected.usageUncertain === true;
    const next = debitLeaf(this.result, this.leafCosts, this.nodeScope, nodeId, id, collected);
    this.deliveryContext?.recovery?.debit(next);
    this.budget.chargeTokens(next.inputTokens, next.outputTokens, uncertain);
  }

  private readonly schemaOf: FlowDeps["schemaOf"] = (node) => resolveNodeSchema(node, this.schemas);

  private readonly cell: FlowDeps["cell"] = (parts, schema) =>
    cellHash(this.specIdentity, parts, schema);

  private bodyDeps() {
    return { control: this.control, result: this.result, collectLeaf: this.collectLeaf.bind(this) };
  }

  private cacheGet(hash: string): unknown {
    const owner = scoped(this.nodeScope, this.currentNode);
    const found = this.cache.get(this.runId, hash, owner);
    if (!found.hit) return CACHE_MISS;
    this.result.delivery.record(this.currentNode, hash);
    if (this.result.delivery.children?.replay(owner, hash, found)) return found.output;
    if (found.cost !== null) addUsageToResult(this.result, owner, found.cost, null, null);
    return found.output;
  }
  private cachePut(hash: string, nodeId: string, output: unknown, cost: Usage): void {
    if (!nonEmpty(output) || this.deliveryContext?.recovery?.state(nodeId) === "confirmed") return;
    this.cache.put(this.runId, hash, scoped(this.nodeScope, nodeId), output, cost);
  }

  async run(spec: WorkflowSpec, args: Readonly<Record<string, unknown>> = {}): Promise<RunResult> {
    this.result = new RunResult();
    this.accounted = new Set();
    this.leafCosts = new Map();
    this.schemas = spec.schemas;
    this.specIdentity = Object.freeze([spec.name, spec.meta.version ?? null, ...this.nodeScope]);
    const ordered = topologicalOrder(spec);
    this.result.nodesTotal = ordered.length;
    this.progressTracker.reset(ordered.map((node) => node.id));
    const deps = this.flowDeps();
    if (!this.result.delivery.prepare(deps, spec, args, this.priorReceipts, this.deliveryContext))
      return this.result;
    if (this.result.delivery.children && !(await this.result.delivery.recover(deps)))
      return this.result;
    this.nestedAnswers = await siblingAnswers(this.checkpointAnswers, ordered, args, this.loader);
    for (const node of ordered) {
      if (stoppedByControl(this.control) || this.deliveryContext?.recovery?.stopped) break;
      this.currentNode = node.id;
      this.progressTracker.markRunning(node.id);
      this.emit({ kind: "node", nodeId: node.id, state: "running" });
      const context = Object.freeze({ args: Object.freeze({ ...args }), ...this.result.outputs });
      let output: unknown = null;
      try {
        const strategy = this.strategies.get(node.type);
        if (strategy === undefined) throw new Error(`unsupported node type ${node.type}`);
        output = await strategy(this, node, context);
      } catch (error) {
        if (error instanceof TokenBudgetExhausted) {
          output = null;
        } else if (error instanceof FanoutRejected) {
          this.recordFault(`${node.id}: ${error.message}`);
          this.result.capTrips += 1;
        } else {
          const cause =
            error instanceof Error ? `${error.name}: ${error.message}` : renderValue(error);
          this.recordFault(`${node.id}: engine fault: ${cause}`);
          this.result.engineFaults += 1;
          this.logError(`workflow: engine fault at node ${node.id}`, error);
        }
      }
      this.result.delivery.children?.output(node.id, output);
      this.result.outputs[node.id] = output;
      this.progressTracker.settle(node.id, output);
      this.emit({ kind: "node", nodeId: node.id, state: output === null ? "null" : "complete" });
      if (output === null) this.result.nullCount += 1;
    }
    await this.result.delivery.verify(deps);
    this.priorReceipts = this.result.delivery.receipts;
    sealRunStatus(this.result, this.control);
    if (stoppedByControl(this.control)) this.result.deliveryStatus = "unverified";
    return this.result;
  }

  private async runAgent(node: Node, context: Readonly<Record<string, unknown>>): Promise<unknown> {
    const prompt = strictResolve(node.fields.prompt, context);
    if (prompt === null) {
      this.recordFault(`${node.id}: upstream null`);
      return null;
    }
    const schema = this.schemaOf(node);
    const parts: unknown[] = [
      node.id,
      "agent",
      renderValue(prompt),
      schema,
      ...routingIdentity(node, this.tiers),
      node.fields.timeout ?? null,
      node.fields.retries ?? null,
    ];
    if (Object.hasOwn(node.fields, "max_iterations")) parts.push(node.fields.max_iterations);
    const hash = this.cell(parts, schema);
    const cached = this.cacheGet(hash);
    if (cached !== CACHE_MISS) return cached;
    if (this.result.delivery.children?.blocked(node.id)) return null;
    const retries = clampInteger(node.fields.retries, 1, MAX_NODE_RETRIES);
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (attempt > 0 && !stoppedByControl(this.control)) this.result.leafRespawns += 1;
      const rendered = renderValue(prompt);
      const attemptPrompt = attempt === 0 ? rendered : `${rendered}\n\n${EMPTY_OUTPUT_CORRECTION}`;
      const leaf = await this.collectLeaf(node, attemptPrompt, schema, {
        role: "agent",
        cellId: hash,
        attempt,
      });
      if (leaf.output === null) return null;
      if (!isEmptyOutput(leaf.output)) {
        this.cachePut(hash, node.id, leaf.output, leaf.usage);
        return leaf.output;
      }
    }
    this.recordFault(`${node.id}: empty output after retry`);
    return null;
  }

  private async runParallel(
    node: Node,
    context: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    const resolved = strictResolve(node.fields.branches, context);
    if (!Array.isArray(resolved)) return null;
    const hash = this.cell([node.id, "parallel", resolved, ...routingIdentity(node, this.tiers)]);
    const cached = this.cacheGet(hash);
    const { runId, cache, result, specIdentity: spec, tiers, control, nodeScope } = this;
    const collectLeaf = this.collectLeaf.bind(this);
    const deps = { runId, cache, result, spec, tiers, control, collectLeaf, nodeScope };
    if (cached !== CACHE_MISS) return recordGroupReplayCost(deps, node, resolved, cached, hash);
    this.gateFanout(resolved.length);
    const leaves = await Promise.all(
      resolved.map((p, i) => collectBranchWithRetries(deps, node, i, renderValue(p))),
    );
    const outputs = leaves.map((leaf) => leaf.output);
    if (outputs.every(nonEmpty)) cache.put(runId, hash, scoped(nodeScope, node.id), outputs, null);
    if (outputs.length === 0 || this.control.cancelled || this.control.paused) return outputs;
    if (outputs.every((output) => output === null))
      this.recordFault(`${node.id}: all ${String(outputs.length)} branches failed`);
    return outputs.every((output) => output === null) ? null : outputs;
  }

  private async runPipeline(
    node: Node,
    context: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    const items = strictResolve(node.fields.items, context);
    const stages: readonly unknown[] = Array.isArray(node.fields.stages)
      ? (node.fields.stages as readonly unknown[])
      : [];
    if (!Array.isArray(items)) return null;
    const itemValues = items as readonly unknown[];
    if (itemValues.length > 0) this.budget.checkFanout(itemValues.length);
    this.noteItems(node.id, 0, items.length);
    let done = 0;
    let expired = false;
    const outputs: unknown[] = Array.from({ length: itemValues.length }, () => null);
    const work = Promise.all(
      itemValues.map(async (item, itemIndex) => {
        let previous: unknown = item;
        for (let stageIndex = 0; stageIndex < stages.length; stageIndex += 1) {
          if (expired) return null;
          const stage = asRecord(stages[stageIndex]);
          if (stage === null) return null;
          const stageContext = Object.freeze({
            ...context,
            item,
            stage: Object.freeze({ result: previous }),
          });
          const prompt = strictResolve(stage.prompt, stageContext);
          if (prompt === null) return null;
          const schema = this.schemaOf(stage);
          const stageNode = new Node(node.id, node.type, { ...node.fields, ...stage });
          const parts: unknown[] = [
            node.id,
            stageIndex,
            itemIndex,
            item,
            renderValue(prompt),
            schema,
            ...routingIdentity(stageNode, this.tiers),
          ];
          if (Object.hasOwn(stage, "max_iterations")) parts.push(stage.max_iterations);
          const hash = this.cell(parts, schema);
          const cached = this.cacheGet(hash);
          if (cached !== CACHE_MISS) {
            previous = cached;
            continue;
          }
          const retries = clampInteger(stage.retries, 2, MAX_NODE_RETRIES);
          let total = usage();
          let settled: unknown = null;
          let winningCost = usage();
          let correction = "";
          for (let attempt = 0; attempt <= retries; attempt += 1) {
            if (attempt > 0 && !stoppedByControl(this.control, () => expired))
              this.result.leafRespawns += 1;
            const leaf = await this.collectLeaf(
              stageNode,
              correction === "" ? renderValue(prompt) : `${renderValue(prompt)}\n\n${correction}`,
              null,
              {
                role: "pipeline.stage",
                cellId: hash,
                itemIndex,
                stageIndex,
                attempt,
                aborted: () => expired,
              },
            );
            total = combine(total, leaf.usage);
            winningCost = leaf.usage;
            settled = leaf.output;
            if (settled === null) break;
            if (isEmptyOutput(settled)) {
              correction = EMPTY_OUTPUT_CORRECTION;
              continue;
            }
            if (schema !== null) {
              const parsed = parseAndValidate(settled, schema);
              if (!parsed.ok) {
                if (attempt < retries) {
                  this.result.validationRetries += 1;
                  correction = correctionPrompt(schema, parsed.error);
                  continue;
                }
                this.recordFault(`${node.id}: schema not satisfied after retries: ${parsed.error}`);
                settled = null;
                break;
              }
              settled = parsed.value;
            }
            break;
          }
          if (!nonEmpty(settled)) {
            if (isEmptyOutput(settled)) this.recordFault(`${node.id}: empty output after retry`);
            return null;
          }
          this.cachePut(hash, node.id, settled, winningCost);
          previous = settled;
        }
        done += 1;
        this.noteItems(node.id, done, items.length);
        outputs[itemIndex] = previous;
        return previous;
      }),
    );
    let resolveDeadline: (value: "timeout") => void = () => undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      resolveDeadline = resolve;
    });
    const timer = setTimeout(() => {
      resolveDeadline("timeout");
    }, this.pipelineTimeoutSeconds * 1000);
    const outcome = await Promise.race([work.then(() => "complete" as const), deadline]);
    clearTimeout(timer);
    if (sealPipelineRatio(this.recordFault.bind(this), node, done, itemValues.length))
      this.result.status = "failed";
    if (outcome === "complete") return outputs;
    expired = true;
    const active = [...this.activeLeaves];
    await Promise.allSettled(active.map((id) => Promise.resolve(this.runtime.cancel(id))));
    this.recordFault(
      `${node.id}: pipeline timeout after ${String(this.pipelineTimeoutSeconds)}s; cancelled ${String(active.length)} active leaf/leaves`,
    );
    void work.catch((error: unknown) => {
      this.logError(`workflow: late pipeline failure at node ${node.id}`, error);
    });
    return outputs;
  }

  private async runVerify(
    node: Node,
    context: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    const finding = strictResolve(node.fields.finding, context);
    if (finding === null) return null;
    const skeptics = Math.max(1, Math.trunc(Number(node.fields.skeptics ?? 1)));
    const lenses = Array.isArray(node.fields.lenses) ? node.fields.lenses : [];
    const hash = this.cell(
      [
        node.id,
        "verify",
        finding,
        skeptics,
        lenses,
        node.fields.kill_if_majority_refute ?? false,
        ...routingIdentity(node, this.tiers),
      ],
      VERIFY_SCHEMA,
    );
    const cached = this.cacheGet(hash);
    if (cached !== CACHE_MISS) return cached;
    this.gateFanout(skeptics);
    const leaves = await Promise.all(
      Array.from({ length: skeptics }, (_, index) => {
        const lens: unknown = lenses[index % Math.max(1, lenses.length)] ?? "general correctness";
        return this.collectLeaf(node, verifyPrompt(finding, lens), VERIFY_SCHEMA, {
          role: "verify.skeptic",
          cellId: hash,
          itemIndex: index,
        });
      }),
    );
    const verdicts = leaves.map((leaf) => asRecord(leaf.output));
    const counted = verdicts.filter((verdict) => verdict !== null);
    const refuted = counted.filter((verdict) => verdict.refuted === true).length;
    const kill = node.fields.kill_if_majority_refute === true;
    const survived = counted.length > 0 && !(kill && refuted * 2 > counted.length);
    if (counted.length === 0)
      this.recordFault(`verify ${node.id}: all skeptics dead (fail-closed)`);
    const result = Object.freeze({
      finding: survived ? finding : null,
      survived,
      refuted,
      skeptics: counted.length,
      verdicts,
    });
    if (counted.length === skeptics)
      this.cachePut(
        hash,
        node.id,
        result,
        leaves.reduce((sum, leaf) => combine(sum, leaf.usage), usage()),
      );
    return result;
  }

  private async runJudgePanel(
    node: Node,
    context: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    const attempts = strictResolve(node.fields.attempts, context);
    if (!Array.isArray(attempts)) return null;
    const judges = Math.max(1, Math.trunc(Number(node.fields.judges ?? 1)));
    const synth = asRecord(node.fields.synthesize);
    this.budget.checkFanout(attempts.length + attempts.length * judges + (synth === null ? 0 : 1));
    const hash = this.cell(
      [node.id, "judge_panel", attempts, judges, synth, ...routingIdentity(node, this.tiers)],
      JUDGE_SCORE_SCHEMA,
    );
    const cached = this.cacheGet(hash);
    if (cached !== CACHE_MISS) return cached;
    this.gateFanout(attempts.length);
    const attemptLeaves = await Promise.all(
      attempts.map((prompt, index) =>
        this.collectLeaf(node, renderValue(prompt), null, {
          role: "judge.attempt",
          cellId: hash,
          itemIndex: index,
        }),
      ),
    );
    const scored: { attempt: unknown; score: number; whole: boolean }[] = [];
    let total = usage();
    let whole = true;
    total = attemptLeaves.reduce((sum, leaf) => combine(sum, leaf.usage), total);
    for (const attempt of attemptLeaves) {
      if (attempt.output === null) {
        whole = false;
        continue;
      }
      let reviews: LeafExecution[];
      try {
        this.gateFanout(judges);
        reviews = await Promise.all(
          Array.from({ length: judges }, (_, judgeIndex) =>
            this.collectLeaf(node, `Score: ${renderValue(attempt.output)}`, JUDGE_SCORE_SCHEMA, {
              role: "judge.review",
              cellId: hash,
              itemIndex: judgeIndex,
            }),
          ),
        );
      } catch (error) {
        if (error instanceof TokenBudgetExhausted) {
          whole = false;
          break;
        }
        throw error;
      }
      total = reviews.reduce((sum, review) => combine(sum, review.usage), total);
      const scores = reviews
        .map((review) => Number(asRecord(review.output)?.score))
        .filter(Number.isFinite);
      if (scores.length > 0)
        scored.push({
          attempt: attempt.output,
          score: scores.reduce((a, b) => a + b, 0) / scores.length,
          whole: scores.length === judges,
        });
      else {
        whole = false;
        this.recordFault(`judge_panel ${node.id}: attempt unscored (all judges dead)`);
      }
    }
    scored.sort((a, b) => b.score - a.score);
    const winner = scored[0]?.attempt ?? null;
    if (winner === null) return null;
    if (synth === null) {
      if (whole && scored.every((entry) => entry.whole))
        this.cachePut(hash, node.id, winner, total);
      return winner;
    }
    const prompt = strictResolve(synth.prompt, Object.freeze({ ...context, winner }));
    let synthesis: LeafExecution;
    try {
      synthesis = await this.collectLeaf(
        node,
        `${renderValue(prompt)}\n\nWINNER:\n${renderValue(winner)}`,
        this.schemaOf(synth),
        { role: "judge.synthesis", cellId: hash },
      );
    } catch (error) {
      if (error instanceof TokenBudgetExhausted) return winner;
      throw error;
    }
    total = combine(total, synthesis.usage);
    if (synthesis.output === null) return null;
    if (whole && scored.every((entry) => entry.whole))
      this.cachePut(hash, node.id, synthesis.output, total);
    return synthesis.output;
  }

  private async runLoop(node: Node, context: Readonly<Record<string, unknown>>): Promise<unknown> {
    const body = asRecord(node.fields.body);
    if (body === null) return null;
    const stopAfter = Math.max(1, Math.trunc(Number(node.fields.stop_after_k_empty ?? 1)));
    const rounds = Math.max(1, Math.trunc(Number(node.fields.max_rounds ?? 1)));
    const firstPrompt = strictResolve(
      body.prompt,
      Object.freeze({ ...context, round: 0, so_far: [] }),
    );
    if (firstPrompt === null) return null;
    const bodySchema = this.schemaOf(body);
    const hash = this.cell(
      loopBodyCellParts(node, this.tiers, firstPrompt, bodySchema, stopAfter, rounds, body),
      bodySchema,
    );
    const cached = this.cacheGet(hash);
    if (cached !== CACHE_MISS) return cached;
    const runBody = makeBodyLeafRunner(this.bodyDeps(), node, body);
    const collected: unknown[] = [];
    let empty = 0;
    let intact = true;
    let total = usage();
    for (let round = 0; round < rounds && empty < stopAfter; round += 1) {
      const prompt = strictResolve(
        body.prompt,
        Object.freeze({ ...context, round, so_far: Object.freeze([...collected]) }),
      );
      if (prompt === null) return null;
      let leaf: LeafExecution;
      try {
        leaf = await runBody(renderValue(prompt), bodySchema, {
          role: "loop.round",
          cellId: hash,
          attempt: round,
        });
      } catch (error) {
        if (error instanceof TokenBudgetExhausted) return collected.length === 0 ? null : collected;
        throw error;
      }
      total = combine(total, leaf.usage);
      if (leaf.output === null) {
        intact = false;
        this.recordFault(`${node.id}: round ${String(round)} dead`);
      } else if (isDryRound(leaf.output)) {
        empty += 1;
      } else {
        collected.push(leaf.output);
        empty = 0;
      }
      if (stopForBudget(this.recordFault.bind(this), node, total, round, rounds, empty, stopAfter))
        break;
    }
    const output = collected;
    if (intact) this.cachePut(hash, node.id, output, total);
    return output;
  }

  private async runNested(
    node: Node,
    context: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    if (this.depth >= MAX_WORKFLOW_DEPTH)
      throw new Error(`workflow nesting exceeds depth ${String(MAX_WORKFLOW_DEPTH)}`);
    if (this.loader === undefined) throw new Error("workflow loader unavailable");
    const reference = strictResolve(node.fields.ref, context);
    if (typeof reference !== "string") return null;
    const parsed = validateSpec(await this.loader(reference));
    if (parsed instanceof ValidationError) {
      this.recordFault(`${node.id}: invalid nested workflow: ${parsed.message}`);
      return null;
    }
    const args = asRecord(strictResolve(node.fields.args ?? {}, context)) ?? {};
    const nested = new WorkflowEngine({
      runtime: this.runtime,
      budget: this.budget,
      pool: this.pool,
      control: this.control,
      tiers: this.tiers,
      cache: this.cache,
      loader: this.loader,
      runId: this.runId,
      segmentId: this.segmentId,
      depth: this.depth + 1,
      nodeScope: [...this.nodeScope, node.id],
      priorReceipts: this.priorReceipts,
      checkpointAnswers: this.nestedAnswers,
      pipelineTimeoutSeconds: this.pipelineTimeoutSeconds,
      ...(this.onEvent === undefined ? {} : { onEvent: this.onEvent }),
      logError: this.logError,
    });
    const result = await nested.run(overrideNestedSpec(parsed, this.routeOverride), args);
    this.result.nullCount += result.nullCount;
    this.result.nodesTotal += result.nodesTotal;
    this.result.tokensIn += result.tokensIn;
    this.result.tokensOut += result.tokensOut;
    this.result.cacheReadTokens += result.cacheReadTokens;
    this.result.cacheWriteTokens += result.cacheWriteTokens;
    this.result.reasoningTokens += result.reasoningTokens;
    for (const [nodeId, cost] of Object.entries(result.nodeCosts))
      this.result.nodeCosts[`sub[${reference}]:${nodeId}`] = cost;
    this.result.validationRetries += result.validationRetries;
    this.result.capTrips += result.capTrips;
    this.result.engineFaults += result.engineFaults;
    this.result.forcingFallbacks += result.forcingFallbacks;
    foldNestedCounters(this.result, result, reference);
    return result.deliveryStatus === "failed" ? null : Object.freeze({ ...result.outputs });
  }

  private async runGate(node: Node, context: Readonly<Record<string, unknown>>): Promise<unknown> {
    const body = asRecord(node.fields.body);
    const validator = strictResolve(node.fields.validator, context);
    if (body === null || validator === null) return null;
    const attempts = Math.min(
      Math.max(1, Math.trunc(Number(node.fields.attempts ?? 2))),
      MAX_GATE_ATTEMPTS,
    );
    this.budget.checkFanout(attempts * 2);
    const prompt = strictResolve(body.prompt, context);
    if (prompt === null) return null;
    const hash = this.cell(
      gateCellParts(node, this.tiers, prompt, this.schemaOf(body), validator, attempts, body),
      GATE_VERDICT_SCHEMA,
    );
    const cached = this.cacheGet(hash);
    if (cached !== CACHE_MISS) return cached;
    const runBody = makeBodyLeafRunner(this.bodyDeps(), node, body);
    let feedback = "";
    let total = usage();
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const draft = await runBody(`${renderValue(prompt)}${feedback}`, this.schemaOf(body), {
        role: "gate.body",
        cellId: hash,
        attempt,
      });
      total = combine(total, draft.usage);
      if (!nonEmpty(draft.output)) {
        feedback = "\n\nPrevious draft was empty; produce a complete draft.";
        continue;
      }
      const review = await this.collectLeaf(
        node,
        `${renderValue(validator)}\n\nCandidate:\n${renderValue(draft.output)}`,
        GATE_VERDICT_SCHEMA,
        { role: "gate.reviewer", cellId: hash, attempt },
      );
      total = combine(total, review.usage);
      const verdict = asRecord(review.output);
      if (verdict?.ok === true) {
        this.cachePut(hash, node.id, draft.output, total);
        return draft.output;
      }
      feedback = `\n\nReviewer feedback: ${renderValue(verdict?.feedback ?? "revise")}`;
    }
    this.recordFault(`${node.id}: gate exhausted ${String(attempts)} attempts`);
    return null;
  }
}
