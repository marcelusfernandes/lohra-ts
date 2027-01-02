import type Database from "better-sqlite3";

import { createTurnNoticesPort } from "../context/notices-overlay.js";
import type { SessionNotice } from "../conversation/types.js";
import { NoticesRepository, SessionRepository } from "../state/index.js";
import type { ChatEffects } from "../state/chat-effects.js";
import { chatWriteRoot } from "../state/chat-intent.js";
import { linkedPausedRun } from "./chat-recovery-workflow.js";

// Audited local queries only. list_models can update the window cache;
// workflow_audit can flush a live audit trail. Unknown tools stay guarded.
export const localQueries = new Set([
  "read_file",
  "skill_view",
  "session_search",
  "workflow_status",
  "workflow_list",
  "workflow_templates",
  "workflow_notices",
  "workflow_leaf_read",
]);

export function isShortContinuation(input: string): boolean {
  return /^(?:continue|continuar|pode continuar|prossiga|retome|resume)[.!?]?$/iu.test(
    input.trim().replace(/\s+/gu, " "),
  );
}

export function readBoundChatIntent(
  lease: ChatEffects,
  id: string,
  scope: {
    readonly cwd: string;
    readonly rootIdentity: string | undefined;
    readonly contractDigest: string | null | undefined;
    readonly reread: boolean;
  },
  expectedReceipt?: string,
) {
  const state = lease.readIntent(id, expectedReceipt);
  if (state.status !== "pending") return state;
  const { intent } = state;
  const { root, rootIdentity } = chatWriteRoot(scope.cwd);
  if (
    root !== intent.root ||
    rootIdentity !== intent.rootIdentity ||
    rootIdentity !== scope.rootIdentity ||
    scope.reread !== (intent.obligations[1] === "read_file") ||
    intent.contractDigest !== scope.contractDigest
  )
    throw new Error("CHAT_VERIFY_RECOVERY_MISMATCH");
  return state;
}

/** Consultado dentro da transação de posse do chat, após a checagem de disputa. */
export function requireUnverifiedContext(
  database: Database.Database,
  session: string,
  home: string,
  tools: boolean,
): string | null {
  const empty = database
    .prepare(
      `SELECT 1 FROM sessions s WHERE s.id = ?
     AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.active = 1)`,
    )
    .get(session);
  if (!empty) return null;
  const workflow = linkedPausedRun(database, session, home);
  if (workflow === null || !tools) throw resendRequest(database, session, workflow !== null);
  return workflow;
}

export function workflowAdvice(run: string): string {
  return (
    "Lohra found one paused workflow bound to this session (run_id: " +
    run +
    "). " +
    "Use workflow_status to check its current state before continuing that run. " +
    "The original chat request is unavailable. Do not infer other work or treat this as new permission."
  );
}

class ResendRequest extends Error {
  constructor(
    readonly notices: readonly SessionNotice[],
    readonly noticeWarning: boolean,
    readonly needsTools: boolean,
  ) {
    super("CHAT_EFFECT_RESEND_REQUEST");
  }
}

function resendRequest(
  database: Database.Database,
  session: string,
  needsTools: boolean,
): ResendRequest {
  let notices: readonly SessionNotice[] = [];
  let noticeWarning = false;
  const warning = () => {
    noticeWarning = true;
  };
  // O aviso de cancelamento é do operador. A leitura sob a mesma transação
  // não reconhece o aviso, nem o usa como contexto para o modelo.
  createTurnNoticesPort({
    repository: new NoticesRepository(database, { warning }),
    sessions: new SessionRepository(database),
    warning,
    onClaimedCancellation: (rows) => {
      notices = rows;
    },
  }).claim(session);
  return new ResendRequest(notices, noticeWarning, needsTools);
}

export function formatRefusal(error: unknown, message: string, json: boolean) {
  const refusal = error instanceof ResendRequest ? error : null;
  const notices = refusal?.notices ?? [];
  const visible = json
    ? ""
    : notices.map((row) => "Lohra session notice: " + row.message + "\n").join("");
  const hint =
    message === "CHAT_VERIFY_RESEND_REQUEST" || message === "CHAT_EFFECT_RESEND_REQUEST"
      ? "No confirmed request for this turn. Please resend the full request.\n"
      : "";
  const workflow = refusal?.needsTools
    ? "A paused workflow is linked. Resume with tools enabled to inspect it.\n"
    : "";
  const warning = refusal?.noticeWarning ? "warning: cancellation notices unavailable\n" : "";
  return { stderr: visible + "error: " + message + "\n" + hint + workflow + warning, notices };
}
