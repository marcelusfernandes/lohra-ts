import { ConversationError } from "../conversation/errors.js";
import { SqliteConversationRepository } from "../conversation/sqlite-repository.js";
import type { TurnCommit, UsageCommit } from "../conversation/types.js";
import type { SessionRepository } from "../state/index.js";

export function fault(error: unknown): string {
  if (
    error instanceof Error &&
    /^CHAT_(SESSION_BUSY|EFFECT_[A-Z_]+|VERIFY_[A-Z_]+)$/u.test(error.message)
  )
    return error.message;
  return "CHAT_EFFECT_STATE_ERROR";
}

// A recusa acontece antes da escrita. Não leve o pedido nem as mensagens
// descartadas para o erro ou para o registro de consumo.
export class RejectedCommit extends ConversationError {
  readonly measured: UsageCommit | null;

  constructor(
    { sessionId, usage, cost, apiCalls }: TurnCommit | UsageCommit,
    code: string,
    message = code,
  ) {
    super(code, message, { sessionId, apiCalls });
    this.measured = usage && { sessionId, usage, cost, apiCalls };
  }
}

export class RereadCutoff extends RejectedCommit {
  constructor(commit: TurnCommit) {
    super(commit, "CHAT_VERIFY_TRUNCATED", "response truncated at the token limit (length)");
  }
}

// A gravação já falhou. Preserve o consumo no JSON sem tentar gravá-lo de novo.
export class PersistenceFailure extends RejectedCommit {}

export class ProtectedRepository extends SqliteConversationRepository {
  constructor(
    sessions: SessionRepository,
    private readonly measuredCalls: () => number,
    private readonly protectUsage: (write: () => void) => void,
    private readonly protect: (commit: TurnCommit, write: () => void) => void,
  ) {
    super(sessions);
  }
  override commitTurn(commit: TurnCommit): void {
    this.protect(commit, () => {
      try {
        super.commitTurn({ ...commit, measuredCalls: this.measuredCalls() });
      } catch {
        // Um trigger pode incluir o pedido privado na mensagem.
        throw new Error("CHAT_EFFECT_STATE_ERROR");
      }
    });
  }
  override commitUsage(commit: UsageCommit): void {
    try {
      this.protectUsage(() => {
        super.commitUsage({ ...commit, measuredCalls: this.measuredCalls() });
      });
    } catch (error) {
      throw new PersistenceFailure(commit, fault(error));
    }
  }
}
