type Environment = Readonly<Record<string, string | undefined>>;

export interface ChatSupervisionTarget {
  readonly sessionId: string;
  readonly taskId: string;
  readonly cwd: string;
  readonly contractDigest: string | null;
}

export interface ChatSupervisionLimits {
  readonly deadlineMs: number;
  readonly maxRestarts: number;
  readonly maxTokens: number;
}

type Denial = "paused" | "cancelled" | "revoked";

export type ChatSupervisionChange =
  | {
      readonly action: "enable";
      readonly expectedRevision: string | null;
      readonly limits: ChatSupervisionLimits;
    }
  | {
      readonly action: "pause" | "cancel" | "revoke";
      readonly expectedRevision: string | null;
    };

export type ChatSupervisionDecision =
  | { readonly status: "absent" }
  | {
      readonly status: "enabled";
      readonly revision: string;
      readonly limits: ChatSupervisionLimits;
    }
  | { readonly status: Denial; readonly revision: string }
  | {
      readonly status: "blocked";
      readonly revision: string;
      readonly reason: "evidence" | "expired";
    };

export function readChatSupervisionDecision(
  _environment: Environment,
  _target: ChatSupervisionTarget,
): ChatSupervisionDecision {
  throw new Error("not implemented: readChatSupervisionDecision");
}

export function recordChatSupervisionDecision(
  _environment: Environment,
  _target: ChatSupervisionTarget,
  _change: ChatSupervisionChange,
): ChatSupervisionDecision {
  throw new Error("not implemented: recordChatSupervisionDecision");
}
