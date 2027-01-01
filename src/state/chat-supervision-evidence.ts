import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import type Database from "better-sqlite3";

import { verifiedFile } from "../commands/chat-recovery-file.js";
import { chatWriteRoot, decodeIntent, maxIntentBytes } from "./chat-intent.js";
import type { ChatSupervisionTarget } from "./chat-supervision.js";

const maxReceiptBytes = 32 * 1024;

interface TaskEvidence {
  readonly intent: unknown;
  readonly expires: unknown;
  readonly receipt: unknown;
}

function inside(root: string, target: string): boolean {
  const path = relative(root, realpathSync.native(target));
  return path !== "" && path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

// This read must not claim the session or discard expired private intent.
// Decode with the same rules as the manual recovery path.
export function supervisionEvidence(
  database: Database.Database,
  target: ChatSupervisionTarget,
): string | undefined {
  const row = database
    .prepare(
      `SELECT CASE WHEN typeof(e.intent_json) = 'text' AND octet_length(e.intent_json) <= ?
                   THEN CAST(e.intent_json AS BLOB) END AS intent,
              e.intent_expires_ms AS expires,
              CASE WHEN typeof(e.receipt) = 'text' AND octet_length(e.receipt) <= ?
                   THEN CAST(e.receipt AS BLOB) END AS receipt
       FROM chat_effects e JOIN sessions s ON s.id = e.session_id
       WHERE s.id = ? AND e.pending = ? AND s.source = 'cli'
         AND s.parent_session_id IS NULL AND s.archived = 0`,
    )
    .get(maxIntentBytes, maxReceiptBytes, target.sessionId, target.taskId) as
    TaskEvidence | undefined;
  if (!row || !Buffer.isBuffer(row.intent) || !Buffer.isBuffer(row.receipt)) return undefined;
  if (typeof row.expires !== "bigint" || row.expires <= BigInt(Date.now())) return undefined;

  try {
    const state = decodeIntent(target.sessionId, target.taskId, row.intent, row.expires);
    if (state.status !== "pending") return undefined;
    const { root, rootIdentity, contractDigest, obligations } = state.intent;
    const current = chatWriteRoot(target.cwd);
    if (
      current.root !== root ||
      current.rootIdentity !== rootIdentity ||
      target.contractDigest !== contractDigest
    )
      return undefined;
    const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(row.receipt);
    const { target: fileTarget } = JSON.parse(raw) as { readonly target?: unknown };
    if (
      typeof fileTarget !== "string" ||
      !isAbsolute(fileTarget) ||
      fileTarget.split(/[\\/]/u).includes("..") ||
      !inside(root, fileTarget)
    )
      return undefined;
    const file = verifiedFile(raw);
    if (
      file.compound !== undefined ||
      file.blocked !== undefined ||
      (file.reread === true) !== (obligations[1] === "read_file") ||
      !inside(root, fileTarget) ||
      chatWriteRoot(target.cwd).rootIdentity !== rootIdentity
    )
      return undefined;

    return createHash("sha256").update(row.intent).update("\0").update(row.receipt).digest("hex");
  } catch {
    // A malformed intent or filesystem/receipt error cannot prove eligibility.
    // Its details can include the private request, contract or paths.
    return undefined;
  }
}
