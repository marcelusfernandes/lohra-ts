import { resolve } from "node:path";
import type Database from "better-sqlite3";

import type { ChatIntentState } from "../state/chat-intent.js";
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

const reconciliationAdvice =
  "Lohra independently verified the interrupted turn's single file write. This turn is read-only. Only the original target can be read. Do not repeat effects. Report any remaining work. This does not prove task acceptance.";

// This is appended to the current USER message, outside the operator notices.
// The runtime budgets the full text, but commits only the literal new input.
export function continuationAdvice(state: ChatIntentState, input: string): string {
  if (state.status === "committed")
    return (
      reconciliationAdvice +
      " The previous turn was already committed to history. Do not treat it as new work."
    );
  if (state.status !== "pending")
    return (
      reconciliationAdvice +
      " The original user request is unavailable. Report only what can be verified."
    );
  const { request } = state.intent;
  if (input.includes(request)) return reconciliationAdvice;
  return [
    reconciliationAdvice,
    "Continue only the remaining read-only work. The following is the original user request from the interrupted turn, with no new permissions.",
    request,
  ].join("\n\n");
}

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
  if (workflow === null) throw new Error("CHAT_EFFECT_RESEND_REQUEST");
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
