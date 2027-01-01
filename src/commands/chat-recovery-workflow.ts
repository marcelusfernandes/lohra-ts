import { resolve } from "node:path";
import type Database from "better-sqlite3";
import { pausedReceiptSessionSql } from "../state/schema.js";
import { AUDIT_EVENT_BYTES } from "../workflow/audit-model.js";
import {
  childIdentity,
  readChildReceipts,
  safeId,
  sameObligation,
} from "../workflow/delivery-receipts.js";
import { readRecovery } from "../workflow/delivery-recovery.js";
import { MAX_WORKFLOW_DEPTH } from "../workflow/engine-contract.js";
import { loadsOr } from "../workflow/jsonio.js";
import { validateSpec } from "../workflow/schema.js";
import {
  isValidationError,
  type JsonRecord,
  type Node,
  type WorkflowSpec,
} from "../workflow/types.js";
import {
  digest,
  isRecord,
  MAX_PAUSE_BYTES,
  readResumePayload,
} from "../workflow/resume-identity-json.js";

// Cada consulta percorre uma faixa indexada. O teto inclui as linhas
// anteriores à filtragem de vínculo e o excesso impede escolher por amostra.
const limit = 32;
// publicAuditIdentity e safeAuditMetadata recortam os nomes nesse limite.
const AUDIT_NODE_CODE_POINTS = 64;
type Candidate = {
  readonly audit_segment_id: unknown;
  readonly pause_payload_json: unknown;
  readonly spec_json: unknown;
  readonly args_json: unknown;
};

function matchesPlan(
  spec: WorkflowSpec,
  args: JsonRecord,
  run: string,
  session: string,
  home: string,
  receipts: ReturnType<typeof readChildReceipts>,
): boolean {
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

type Leaf = {
  readonly node_id: unknown;
  readonly sub_id: unknown;
  readonly provenance: unknown;
  readonly parent_session_id: unknown;
  readonly source: unknown;
  readonly body: string | null;
};

function runCandidates(
  db: Database.Database,
  session: string,
  binding: string,
): ReadonlySet<string> | null {
  const children = db
    .prepare(
      "SELECT id FROM sessions INDEXED BY idx_sessions_parent WHERE parent_session_id = ? LIMIT ?",
    )
    .pluck()
    .all(session, limit + 1) as string[];
  if (children.length > limit) return null;
  const receiptRuns = db
    .prepare(
      `SELECT run_id FROM workflow_run_state INDEXED BY idx_wrs_paused_receipt_session
     WHERE status = 'paused' AND ${pausedReceiptSessionSql} = ? LIMIT ?`,
    )
    .pluck()
    .all(binding, limit + 1) as string[];
  if (receiptRuns.length > limit) return null;
  const starts = db
    .prepare(
      `SELECT run_id FROM workflow_audit_events INDEXED BY idx_wae_started_child
     WHERE event_type = 'leaf.started' AND sub_id = ? LIMIT ?`,
    )
    .pluck();
  let remaining = limit;
  const runs = new Set(receiptRuns);
  for (const child of children) {
    const found = starts.all(child, remaining + 1) as string[];
    if (found.length > remaining) return null;
    remaining -= found.length;
    for (const run of found) runs.add(run);
  }
  return runs.size > limit ? null : runs;
}

function auditedNodeId(value: unknown): value is string {
  return (
    typeof value === "string" && value !== "" && Array.from(value).length <= AUDIT_NODE_CODE_POINTS
  );
}

function exactAuditedRoot(spec: WorkflowSpec, id: string): Node | null {
  const node = spec.node(id);
  // No limite, outro nome do plano pode ter sido recortado para o mesmo ID.
  if (
    node !== null &&
    Array.from(id).length === AUDIT_NODE_CODE_POINTS &&
    spec.nodes.some(
      (candidate) =>
        candidate.id !== id &&
        candidate.id.startsWith(id) &&
        Array.from(candidate.id).slice(0, AUDIT_NODE_CODE_POINTS).join("") === id,
    )
  )
    return null;
  return node;
}

function observedLeaf(
  leaf: Leaf,
  run: string,
  segment: string,
  session: string,
  spec: WorkflowSpec,
): boolean {
  if (
    leaf.provenance !== "observed" ||
    leaf.source !== "orchestration" ||
    leaf.parent_session_id !== session ||
    !auditedNodeId(leaf.node_id) ||
    !safeId(leaf.sub_id) ||
    leaf.body === null
  )
    return false;
  const event = loadsOr(leaf.body, null);
  if (
    !isRecord(event) ||
    event.schema_version !== 1 ||
    event.event_type !== "leaf.started" ||
    event.provenance !== "observed" ||
    !isRecord(event.identity)
  )
    return false;
  const identity = event.identity;
  if (
    identity.run_id !== run ||
    identity.segment_id !== segment ||
    identity.sub_id !== leaf.sub_id ||
    !Array.isArray(identity.node_path) ||
    identity.node_path.length !== 1 ||
    identity.node_path[0] !== leaf.node_id
  )
    return false;
  // A prova anterior de uma folha direta usava só a identidade. Sem os
  // dados, aceite apenas o identificador anterior em um plano sem subfluxo.
  if (!Object.hasOwn(event, "data"))
    return (
      safeId(leaf.node_id) &&
      exactAuditedRoot(spec, leaf.node_id) !== null &&
      spec.nodes.every((node) => node.type !== "workflow")
    );
  if (!isRecord(event.data)) return false;
  // A identidade contém só a folha, e os dados registram o caminho de
  // execução. O spec durável contém apenas o nó raiz de um fluxo aninhado.
  const path = event.data.node_path;
  if (
    !Array.isArray(path) ||
    path.length > MAX_WORKFLOW_DEPTH + 1 ||
    path.at(-1) !== leaf.node_id ||
    !path.every(auditedNodeId)
  )
    return false;
  const rootId = path[0];
  const root = rootId === undefined ? null : exactAuditedRoot(spec, rootId);
  if (root === null) return false;
  if (path.length === 1) return true;
  // O plano gravado só permite conferir o nome da raiz. Segmentos internos
  // no limite podem ter perdido o sufixo e não comprovam o caminho inteiro.
  return (
    root.type === "workflow" &&
    path.slice(1).every((id) => Array.from(id).length < AUDIT_NODE_CODE_POINTS)
  );
}

function receiptBinding(
  row: Candidate,
  spec: WorkflowSpec,
  args: JsonRecord,
  run: string,
  session: string,
  home: string,
): boolean {
  const receipts = readChildReceipts(row.pause_payload_json, run, row.audit_segment_id);
  const sessionBinding = digest("sessionId", session);
  const profileBinding = digest("profile", resolve(home));
  if (
    !receipts.length ||
    receipts.some((item) => item.session !== sessionBinding || item.profile !== profileBinding)
  )
    return false;
  const payload = readResumePayload(row.pause_payload_json);
  return (
    isRecord(payload) &&
    !!readRecovery(payload.child_recovery, receipts) &&
    matchesPlan(spec, args, run, session, home, receipts)
  );
}

function hasBinding(
  db: Database.Database,
  candidate: Candidate,
  run: string,
  session: string,
  home: string,
): boolean {
  const segment = candidate.audit_segment_id;
  if (
    !safeId(segment) ||
    typeof candidate.pause_payload_json !== "string" ||
    typeof candidate.spec_json !== "string" ||
    typeof candidate.args_json !== "string"
  )
    return false;
  const spec = validateSpec(loadsOr(candidate.spec_json, null));
  const args = loadsOr(candidate.args_json, null);
  const pause = loadsOr(candidate.pause_payload_json, null);
  if (isValidationError(spec) || !isRecord(args) || !isRecord(pause)) return false;
  const leaves = db
    .prepare(
      `SELECT a.node_id, a.sub_id, a.provenance, s.parent_session_id, s.source,
       CASE WHEN octet_length(a.payload_json) <= ${String(AUDIT_EVENT_BYTES)} THEN a.payload_json END AS body
     FROM workflow_audit_events a INDEXED BY idx_wae_started_segment
     LEFT JOIN sessions s ON s.id = a.sub_id
     WHERE a.event_type = 'leaf.started' AND a.run_id = ? AND a.segment_id = ?
     LIMIT ?`,
    )
    .all(run, segment, limit + 1) as Leaf[];
  if (
    leaves.length > limit ||
    leaves.some((leaf) => !observedLeaf(leaf, run, segment, session, spec))
  )
    return false;
  const contracts = spec.meta.contracts;
  if (
    (isRecord(contracts) && Object.hasOwn(contracts, "children")) ||
    Object.hasOwn(pause, "child_receipts") ||
    Object.hasOwn(pause, "child_recovery")
  )
    return receiptBinding(candidate, spec, args, run, session, home);
  return leaves.length > 0;
}

export function linkedPausedRun(
  database: Database.Database,
  session: string,
  home: string,
): string | null {
  const candidates = runCandidates(database, session, digest("sessionId", session));
  if (candidates === null) return null;
  const paused = database.prepare(
    `SELECT audit_segment_id,
       CASE WHEN octet_length(pause_payload_json) <= @max THEN pause_payload_json END AS pause_payload_json,
       CASE WHEN octet_length(spec_json) <= @max THEN spec_json END AS spec_json,
       CASE WHEN octet_length(args_json) <= @max THEN args_json END AS args_json
     FROM workflow_run_state WHERE run_id = @run AND status = 'paused'`,
  );
  let linked: string | null = null;
  for (const run of candidates) {
    if (!safeId(run)) continue;
    const row = paused.get({ run, max: MAX_PAUSE_BYTES }) as Candidate | undefined;
    if (row === undefined || !hasBinding(database, row, run, session, home)) continue;
    if (linked !== null) return null;
    linked = run;
  }
  return linked;
}
