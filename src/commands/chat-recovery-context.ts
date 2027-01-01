import { resolve } from "node:path";
import type Database from "better-sqlite3";

import { createTurnNoticesPort } from "../context/notices-overlay.js";
import type { SessionNotice } from "../conversation/types.js";
import { NoticesRepository, SessionRepository } from "../state/index.js";
import {
  childIdentity,
  readChildReceipts,
  safeId,
  sameObligation,
} from "../workflow/delivery-receipts.js";
import { readRecovery } from "../workflow/delivery-recovery.js";
import { loadsOr } from "../workflow/jsonio.js";
import { validateSpec } from "../workflow/schema.js";
import { isValidationError } from "../workflow/types.js";
import {
  digest,
  isRecord,
  MAX_PAUSE_BYTES,
  readResumePayload,
} from "../workflow/resume-identity-json.js";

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

const candidateLimit = 32;
type Candidate = {
  readonly run_id: unknown;
  readonly audit_segment_id: unknown;
  readonly pause_payload_json: unknown;
  readonly spec_json: unknown;
  readonly args_json: unknown;
};

function matchesPlan(
  row: Candidate,
  run: string,
  session: string,
  home: string,
  receipts: ReturnType<typeof readChildReceipts>,
): boolean {
  const spec = validateSpec(loadsOr(row.spec_json, null));
  const args = loadsOr(row.args_json, null);
  if (isValidationError(spec) || !isRecord(args)) return false;
  const contracts = spec.meta.contracts;
  if (!isRecord(contracts)) return false;
  const children: unknown = contracts.children;
  if (!Array.isArray(children) || children.length !== receipts.length) return false;
  const identity = childIdentity(spec, args, session, home, run);
  return receipts.every((receipt) => {
    const child: unknown = children.find(
      (item: unknown) => isRecord(item) && item.node === receipt.node,
    );
    const node = spec.node(receipt.node);
    return (
      isRecord(child) &&
      typeof child.path === "string" &&
      node?.type === "agent" &&
      sameObligation(receipt, {
        ...identity(node, child.path),
        required: child.required,
        verify: child.verify,
      })
    );
  });
}

function linkedPausedRun(
  database: Database.Database,
  session: string,
  home: string,
): string | null {
  const sessionBinding = digest("sessionId", session);
  const profileBinding = digest("profile", resolve(home));
  // A primeira filtragem só limita a busca. O vínculo vem do recibo durável
  // validado e do registro de recuperação do segmento corrente.
  const candidates = database
    .prepare(
      `SELECT run_id, audit_segment_id, pause_payload_json, spec_json, args_json FROM workflow_run_state
     WHERE status = 'paused'
       AND octet_length(spec_json) <= ? AND octet_length(args_json) <= ?
       AND octet_length(pause_payload_json) <= ? AND instr(pause_payload_json, ?) > 0
     LIMIT ?`,
    )
    .all(
      MAX_PAUSE_BYTES,
      MAX_PAUSE_BYTES,
      MAX_PAUSE_BYTES,
      sessionBinding,
      candidateLimit + 1,
    ) as Candidate[];
  if (candidates.length > candidateLimit) return null;
  let linked: string | null = null;
  for (const row of candidates) {
    const { run_id: run, audit_segment_id: segment, pause_payload_json: raw } = row;
    if (!safeId(run)) continue;
    const receipts = readChildReceipts(raw, run, segment);
    if (
      !receipts.length ||
      receipts.some((item) => item.session !== sessionBinding || item.profile !== profileBinding)
    )
      continue;
    const payload = readResumePayload(raw);
    if (
      !isRecord(payload) ||
      !readRecovery(payload.child_recovery, receipts) ||
      !matchesPlan(row, run, session, home, receipts)
    )
      continue;
    if (linked !== null) return null;
    linked = run;
  }
  return linked;
}

/** Consultado dentro da transação de posse do chat, após a checagem de disputa. */
export function requireUnverifiedContext(
  database: Database.Database,
  session: string,
  home: string,
): string | null {
  const empty = database
    .prepare(
      `SELECT 1 FROM sessions s WHERE s.id = ?
     AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.active = 1)`,
    )
    .get(session);
  if (!empty) return null;
  const workflow = linkedPausedRun(database, session, home);
  if (workflow === null) throw resendRequest(database, session);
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
  ) {
    super("CHAT_EFFECT_RESEND_REQUEST");
  }
}

function resendRequest(database: Database.Database, session: string): ResendRequest {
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
  return new ResendRequest(notices, noticeWarning);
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
  const warning = refusal?.noticeWarning ? "warning: cancellation notices unavailable\n" : "";
  return { stderr: visible + "error: " + message + "\n" + hint + warning, notices };
}
