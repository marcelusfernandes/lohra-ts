import type Database from "better-sqlite3";
import type { ChatEffects } from "./chat-effects.js";
import type { ChatSupervisionDecision, ChatSupervisionTarget } from "./chat-supervision.js";
import type { UsageIncrement } from "./session-repository.js";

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
    "not_completed" | "not_started" | "decision" | "usage" | "over_budget" | "already_settled";
}

export interface ChatSupervisionResources {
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
    onAccept?: (resources: ChatSupervisionResources) => undefined,
  ): ChatSupervisionSettlement;
  close(): void;
}

export function readChatSupervisionBudget(
  _environment: Environment,
  _target: ChatSupervisionBudgetTarget,
): ChatSupervisionBudget {
  throw new Error("not implemented: readChatSupervisionBudget");
}

export function reserveChatSupervisionAttempt(
  _environment: Environment,
  _target: ChatSupervisionBudgetTarget,
  _quote: ChatSupervisionQuote,
): ChatSupervisionAttempt {
  throw new Error("not implemented: reserveChatSupervisionAttempt");
}
