import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type Database from "better-sqlite3";

import { validSessionId } from "../learn/inbox.js";
import { ChatEffects } from "./chat-effects.js";
import {
  attemptBalance,
  attemptRow,
  emptyBalance,
  insertAttempt,
  projectUsage,
  startAttempt,
  storeSettlement,
  type AttemptKey,
  type Balance,
} from "./chat-supervision-attempts.js";
import {
  openChatSupervisionProfile,
  SupervisionError,
  type OpenSupervisionProfile,
} from "./chat-supervision-profile.js";
import {
  checkEnableDirectory,
  claimSupervisionLease,
  readDecisionInProfile,
  sharesDirectory,
  type ChatSupervisionDecision,
  type ChatSupervisionLimits,
  type ChatSupervisionTarget,
} from "./chat-supervision.js";
import type { StateConnection } from "./connection.js";
import { SessionRepository, type UsageIncrement } from "./session-repository.js";

type Environment = Readonly<Record<string, string | undefined>>;

export interface ChatSupervisionBudgetTarget extends Pick<
  ChatSupervisionTarget,
  "sessionId" | "taskId" | "cwd"
> {
  readonly observe: () =>
    Pick<ChatSupervisionTarget, "contractDigest" | "contextIdentity"> | undefined;
}

export interface ChatSupervisionQuote {
  readonly expectedRevision: string;
  readonly maxTokens: number;
}

export interface ChatSupervisionBudget {
  readonly decision: ChatSupervisionDecision;
  readonly restartsUsed: number;
  readonly knownTokens: number;
  readonly knownCostUsd: number | null;
  readonly unknownUsage: number;
  readonly unknownPrice: number;
  readonly openAttempts: number;
}

export interface ChatSupervisionUsage extends UsageIncrement {
  readonly apiCalls: number;
  readonly measuredCalls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface ChatSupervisionResult {
  readonly outcome: "completed" | "failed" | "cancelled";
  readonly usage?: ChatSupervisionUsage;
}

export interface ChatSupervisionSettlement {
  readonly accepted: boolean;
  readonly recordedUsage: boolean;
  readonly reason?:
    | "not_completed"
    | "not_started"
    | "decision"
    | "unavailable"
    | "history"
    | "usage"
    | "over_budget"
    | "already_settled";
}

export interface ChatSupervisionResources {
  readonly connection: StateConnection;
  readonly database: Database.Database;
  readonly lease: ChatEffects;
  readonly maxTokens: number;
  readonly deadlineMs: number;
}

export interface ChatSupervisionAttempt {
  readonly id: string;
  start(): ChatSupervisionResources;
  revalidate(): void;
  settle(
    result: ChatSupervisionResult,
    onAccept?: (resources: ChatSupervisionResources) => unknown,
  ): ChatSupervisionSettlement;
  close(): void;
}

const revisionPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;

function checkTarget(target: ChatSupervisionBudgetTarget | null | undefined): void {
  if (
    !target ||
    typeof target.sessionId !== "string" ||
    !validSessionId(target.sessionId) ||
    typeof target.taskId !== "string" ||
    !validSessionId(target.taskId) ||
    target.sessionId === target.taskId ||
    typeof target.cwd !== "string" ||
    typeof target.observe !== "function"
  )
    throw new SupervisionError("INVALID");
}

function decisionAt(
  profile: OpenSupervisionProfile,
  target: ChatSupervisionBudgetTarget,
  requireTable = false,
) {
  return readDecisionInProfile(
    profile.database,
    profile.id,
    profile.directory,
    { sessionId: target.sessionId, taskId: target.taskId, cwd: target.cwd, contractDigest: null },
    target.observe,
    requireTable,
  );
}

function budgetTable(database: Database.Database): boolean {
  const kind = database
    .prepare(
      "SELECT type FROM pragma_table_list WHERE schema = 'main' AND name = 'chat_supervision_attempts'",
    )
    .pluck()
    .get();
  if (kind === undefined) return false;
  if (kind !== "table") throw new SupervisionError("STATE");
  return true;
}

export function readChatSupervisionBudget(
  environment: Environment,
  target: ChatSupervisionBudgetTarget,
): ChatSupervisionBudget {
  checkTarget(target);
  const profile = openChatSupervisionProfile(environment, true);
  if (!profile) return { ...emptyBalance, decision: { status: "absent" } };
  try {
    return profile.run(() => {
      const decision = decisionAt(profile, target);
      const table = budgetTable(profile.database);
      if (!table && decision.status !== "absent") throw new SupervisionError("STATE");
      const balance = table
        ? attemptBalance(profile.database, [profile.id, target.sessionId, target.taskId])
        : emptyBalance;
      return { ...balance, decision };
    });
  } finally {
    profile.close();
  }
}

function enabled(
  profile: OpenSupervisionProfile,
  target: ChatSupervisionBudgetTarget,
  revision: string,
) {
  const decision = decisionAt(profile, target, true);
  if (decision.status !== "enabled" || decision.revision !== revision)
    throw new SupervisionError("DECISION");
  return decision.limits;
}

function checkBalance(
  balance: Balance,
  maxRestarts: number,
  maxTokens: number,
  quote: number,
): void {
  if (
    balance.unknownUsage !== 0 ||
    balance.openAttempts !== 0 ||
    balance.restartsUsed >= maxRestarts ||
    quote > maxTokens - balance.knownTokens
  )
    throw new SupervisionError("BUDGET");
}

function fenceOf(lease: ChatEffects, taskId: string): string {
  try {
    return lease.supervisionFence(taskId);
  } catch (error) {
    if (error instanceof Error && error.message === "CHAT_EFFECT_FENCE_LOST")
      throw new SupervisionError("FENCE");
    throw error;
  }
}

type Reason = NonNullable<ChatSupervisionSettlement["reason"]>;

class HistoryRejection extends Error {
  constructor(readonly reason: Reason) {
    super("CHAT_SUPERVISION_" + reason.toUpperCase());
  }
}

class HeldAttempt implements ChatSupervisionAttempt {
  #closed = false;

  constructor(
    private readonly profile: OpenSupervisionProfile,
    private readonly target: ChatSupervisionBudgetTarget,
    private readonly lease: ChatEffects,
    private readonly key: AttemptKey,
    private readonly limits: ChatSupervisionLimits,
  ) {}

  get id(): string {
    return this.key.id;
  }

  private get database(): Database.Database {
    return this.profile.database;
  }

  private assertFence(): void {
    if (this.#closed) throw new SupervisionError("ATTEMPT");
    if (fenceOf(this.lease, this.target.taskId) !== this.key.fence)
      throw new SupervisionError("FENCE");
  }

  private current() {
    this.assertFence();
    return attemptRow(this.database, this.key);
  }

  private check() {
    const limits = enabled(this.profile, this.target, this.key.revision);
    if (!isDeepStrictEqual(limits, this.limits)) throw new SupervisionError("DECISION");
    checkBalance(
      attemptBalance(this.database, this.key.task, this.id),
      limits.maxRestarts,
      limits.maxTokens,
      this.key.quote,
    );
    if (limits.deadlineMs <= Date.now()) throw new SupervisionError("DECISION");
    this.current();
    return limits;
  }

  private resources(deadlineMs: number): ChatSupervisionResources {
    const database = this.database;
    const journalMode = database.pragma("journal_mode", { simple: true });
    if (journalMode !== "wal" && journalMode !== "delete") throw new SupervisionError("STATE");
    const ftsEnabled = Boolean(
      database
        .prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'messages_fts'")
        .get(),
    );
    const connection: StateConnection = {
      database,
      ftsEnabled,
      journalMode,
      journalFallback: journalMode === "delete",
      close: () => {
        this.close();
      },
    };
    return { connection, database, lease: this.lease, maxTokens: this.key.quote, deadlineMs };
  }

  public start(): ChatSupervisionResources {
    return this.profile.run(() => {
      const previous = this.current();
      if (previous.started !== 0n || previous.outcome !== null)
        throw new SupervisionError("ATTEMPT");
      this.check();
      startAttempt(this.database, this.key);
      return this.resources(this.check().deadlineMs);
    });
  }

  public revalidate(): void {
    this.profile.run(() => {
      if (this.current().outcome !== null) throw new SupervisionError("ATTEMPT");
      this.check();
    });
  }

  private decisionForSettlement(): { deadlineMs: number } | Reason {
    try {
      return { deadlineMs: this.check().deadlineMs };
    } catch (error) {
      if (error instanceof SupervisionError) {
        if (error.fault === "DECISION" || error.fault === "INVALID") return "decision";
        if (error.fault === "BUDGET") return "over_budget";
        if (error.fault === "FENCE" || error.fault === "ATTEMPT") throw error;
      }
      // A broken or unavailable decision must not erase a proven charge.
      return "unavailable";
    }
  }

  private finish(
    outcome: ChatSupervisionResult["outcome"],
    started: boolean,
    hadOutcome: boolean,
    usage: ReturnType<typeof projectUsage> | undefined,
    onAccept: ((resources: ChatSupervisionResources) => unknown) | undefined,
  ): Reason | undefined {
    if (hadOutcome) return "already_settled";
    if (!started) return "not_started";
    if (outcome !== "completed") return "not_completed";
    const permission = this.decisionForSettlement();
    if (typeof permission === "string") return permission;
    if (!usage?.complete) return "usage";
    if (usage.tokens > this.key.quote) return "over_budget";
    if (onAccept) {
      const repository = new SessionRepository(this.database);
      const usageBefore = repository.usage(this.target.sessionId);
      const persist = this.database.transaction(() => {
        this.lease.confirmSupervisionHistory(
          this.target.taskId,
          () => {
            if (
              onAccept(this.resources(permission.deadlineMs)) !== undefined ||
              !isDeepStrictEqual(usageBefore, repository.usage(this.target.sessionId))
            )
              throw new SupervisionError("STATE");
          },
          () => {
            this.current();
            const final = this.decisionForSettlement();
            if (typeof final === "string") throw new HistoryRejection(final);
          },
        );
        if (permission.deadlineMs <= Date.now()) throw new HistoryRejection("decision");
      });
      try {
        persist();
      } catch (error) {
        if (error instanceof HistoryRejection) return error.reason;
        if (
          error instanceof SupervisionError &&
          (error.fault === "FENCE" || error.fault === "ATTEMPT")
        )
          throw error;
        // The history savepoint failed. Preserve the ledger and the charge.
        return "history";
      }
      return undefined;
    }
    return permission.deadlineMs <= Date.now() ? "decision" : undefined;
  }

  public settle(
    result: ChatSupervisionResult,
    onAccept?: (resources: ChatSupervisionResources) => unknown,
  ): ChatSupervisionSettlement {
    const { outcome, usage } = result;
    checkOutcome(outcome);
    const measured = usage === undefined ? undefined : projectUsage(usage);
    return this.profile.run(() => {
      const previous = this.current();
      if (previous.usage_json !== null) {
        if (measured && measured.raw !== previous.usage_json) throw new SupervisionError("ATTEMPT");
        return { accepted: false, recordedUsage: false, reason: "already_settled" };
      }
      const started = previous.started === 1n;
      if (!started && (measured || outcome === "completed")) throw new SupervisionError("ATTEMPT");
      if (previous.outcome !== null && !measured)
        return { accepted: false, recordedUsage: false, reason: "already_settled" };
      if (measured) {
        const repository = new SessionRepository(this.database);
        this.lease.commitUsage(this.target.taskId, () => {
          repository.addUsage(this.target.sessionId, measured.increment);
        });
      }
      this.current();
      const reason = this.finish(outcome, started, previous.outcome !== null, measured, onAccept);
      storeSettlement(
        this.database,
        this.key,
        previous,
        previous.outcome ?? outcome,
        previous.accepted === 1n || reason === undefined,
        measured,
      );
      this.current();
      return reason
        ? { accepted: false, recordedUsage: measured !== undefined, reason }
        : { accepted: true, recordedUsage: true };
    });
  }

  public close(): void {
    if (this.#closed) return;
    // Only a committed release can stand in for an active fence.
    if (this.database.inTransaction) throw new SupervisionError("STATE");
    try {
      if (this.lease.supervisionReleased(this.target.taskId)) return;
      this.profile.run(() => {
        this.assertFence();
        this.lease.release(false, this.target.taskId);
      });
    } finally {
      this.#closed = true;
      this.profile.close();
    }
  }
}

function checkOutcome(outcome: unknown): void {
  if (outcome !== "completed" && outcome !== "failed" && outcome !== "cancelled")
    throw new SupervisionError("INVALID");
}

function checkQuote(quote: ChatSupervisionQuote | null | undefined): void {
  if (
    !quote ||
    typeof quote.expectedRevision !== "string" ||
    !revisionPattern.test(quote.expectedRevision) ||
    !Number.isSafeInteger(quote.maxTokens) ||
    quote.maxTokens <= 0
  )
    throw new SupervisionError("INVALID");
}

export function reserveChatSupervisionAttempt(
  environment: Environment,
  target: ChatSupervisionBudgetTarget,
  quote: ChatSupervisionQuote,
): ChatSupervisionAttempt {
  checkTarget(target);
  checkQuote(quote);
  const { expectedRevision, maxTokens } = quote;
  const scope = {
    sessionId: target.sessionId,
    taskId: target.taskId,
    cwd: target.cwd,
    observe: target.observe,
  };
  checkEnableDirectory(environment, scope);
  const profile = openChatSupervisionProfile(environment, false, (directory) => {
    if (sharesDirectory(directory, scope.cwd)) throw new SupervisionError("PROFILE_ROOT");
  });
  if (!profile) throw new SupervisionError("STATE");
  const database = profile.database;
  const lease = new ChatEffects(database, scope.sessionId);
  try {
    const { key, limits } = profile.run(() => {
      const task = [profile.id, scope.sessionId, scope.taskId] as const;
      const limits = enabled(profile, scope, expectedRevision);
      if (claimSupervisionLease(lease) !== scope.taskId) throw new SupervisionError("DECISION");
      checkBalance(attemptBalance(database, task), limits.maxRestarts, limits.maxTokens, maxTokens);
      const fence = fenceOf(lease, scope.taskId);
      const reservation = {
        task,
        id: randomUUID(),
        fence,
        revision: expectedRevision,
        quote: maxTokens,
      };
      insertAttempt(database, reservation);
      lease.trackSupervision(scope.taskId);
      if (!isDeepStrictEqual(limits, enabled(profile, scope, expectedRevision)))
        throw new SupervisionError("DECISION");
      if (fenceOf(lease, scope.taskId) !== fence) throw new SupervisionError("FENCE");
      return { key: reservation, limits };
    });
    return new HeldAttempt(profile, scope, lease, key, limits);
  } catch (error) {
    profile.close();
    throw error;
  }
}
