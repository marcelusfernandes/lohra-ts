import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import Database from "better-sqlite3";

import { validSessionId } from "../learn/inbox.js";
import { ChatEffects } from "./chat-effects.js";
import { stateDatabasePath } from "./connection.js";
import { inspectSupervisionEvidence, supervisionEvidence } from "./chat-supervision-evidence.js";
import {
  ChatSupervisionSnapshotUnavailable,
  withChatSupervisionSnapshot,
} from "./chat-supervision-snapshot.js";

type Environment = Readonly<Record<string, string | undefined>>;

export interface ChatSupervisionTarget {
  readonly sessionId: string;
  readonly taskId: string;
  readonly cwd: string;
  readonly contractDigest: string | null;
  readonly contextIdentity?: string;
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
      readonly reason: "evidence" | "expired" | "profile_root";
    };

const denial = { pause: "paused", cancel: "cancelled", revoke: "revoked" } as const;
const digestPattern = /^[a-f0-9]{64}$/u;
const revisionPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const maxInteger = BigInt(Number.MAX_SAFE_INTEGER);

type Fault = "INVALID" | "STATE" | "STALE" | "EVIDENCE" | "CANCELLED" | "BUSY" | "PROFILE_ROOT";

class SupervisionError extends Error {
  constructor(fault: Fault) {
    super(fault === "BUSY" ? "CHAT_SESSION_BUSY" : "CHAT_SUPERVISION_" + fault);
  }
}

interface DecisionRow {
  readonly revision: string;
  readonly status: string;
  readonly evidence_id: string | null;
  readonly deadline_ms: bigint | null;
  readonly max_restarts: bigint | null;
  readonly max_tokens: bigint | null;
}

type Key = readonly [profileId: string, sessionId: string, taskId: string];

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function checkedTarget(target: ChatSupervisionTarget | null | undefined): void {
  if (
    !target ||
    typeof target.sessionId !== "string" ||
    !validSessionId(target.sessionId) ||
    typeof target.taskId !== "string" ||
    !validSessionId(target.taskId) ||
    target.sessionId === target.taskId ||
    typeof target.cwd !== "string" ||
    (target.contextIdentity !== undefined && !digestPattern.test(target.contextIdentity)) ||
    (target.contractDigest !== null &&
      (typeof target.contractDigest !== "string" || !digestPattern.test(target.contractDigest)))
  )
    throw new SupervisionError("INVALID");
}

function checkedChange(change: ChatSupervisionChange | null | undefined): void {
  if (
    !change ||
    !(change.action === "enable" || Object.hasOwn(denial, change.action)) ||
    (change.expectedRevision !== null &&
      (typeof change.expectedRevision !== "string" ||
        !revisionPattern.test(change.expectedRevision)))
  )
    throw new SupervisionError("INVALID");
  if (change.action !== "enable") return;
  const limits: ChatSupervisionLimits | undefined = Object.getOwnPropertyDescriptor(
    change,
    "limits",
  )?.value as ChatSupervisionLimits | undefined;
  if (
    !limits ||
    !positive(limits.deadlineMs) ||
    limits.deadlineMs <= Date.now() ||
    !positive(limits.maxRestarts) ||
    !positive(limits.maxTokens)
  )
    throw new SupervisionError("INVALID");
}

interface ProfileLocation {
  readonly directory: BigIntStats;
  readonly file: BigIntStats;
}

function observeProfile(path: string): ProfileLocation {
  const directory = statSync(dirname(path), { bigint: true });
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!directory.isDirectory() || !file?.isFile() || file.size === 0n || file.nlink !== 1n)
    throw new SupervisionError("STATE");
  return { directory, file };
}

function sameEntry(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    (process.platform !== "darwin" || left.birthtimeNs === right.birthtimeNs)
  );
}

function confirmProfile(expected: ProfileLocation, current: ProfileLocation): void {
  if (!sameEntry(expected.directory, current.directory) || !sameEntry(expected.file, current.file))
    throw new SupervisionError("STATE");
}

function physicalProfileId({ directory, file }: ProfileLocation): string {
  const birth = process.platform === "darwin" ? [directory.birthtimeNs, file.birthtimeNs] : [];
  return createHash("sha256")
    .update([directory.dev, directory.ino, file.dev, file.ino, ...birth].join(":"))
    .digest("hex");
}

function withProfile<T>(
  environment: Environment,
  readonly: boolean,
  run: (database: Database.Database, profileId: string, directory: BigIntStats) => T,
  beforeOpen?: (directory: BigIntStats) => void,
): T | undefined {
  try {
    const requestedPath = resolve(stateDatabasePath(environment));
    const requestedFile = lstatSync(requestedPath, { bigint: true, throwIfNoEntry: false });
    if (!requestedFile && readonly) return undefined;
    if (!requestedFile?.isFile()) throw new SupervisionError("STATE");

    const path = join(realpathSync.native(dirname(requestedPath)), basename(requestedPath));
    const before = observeProfile(path);
    const { directory, file } = before;
    if (!sameEntry(requestedFile, file)) throw new SupervisionError("STATE");
    beforeOpen?.(directory);

    // See the live WAL. This opener never performs migration or creates state.
    const database = new Database(path, { readonly, fileMustExist: true });
    try {
      // Check directory entries around the open itself. The transaction can
      // legitimately create WAL/SHM files, so compare identity there instead.
      const after = observeProfile(path);
      confirmProfile(before, after);
      if (
        directory.ctimeNs !== after.directory.ctimeNs ||
        directory.mtimeNs !== after.directory.mtimeNs
      )
        throw new SupervisionError("STATE");

      database.defaultSafeIntegers(true);
      database.pragma("trusted_schema = OFF");
      const databases = database.pragma("database_list") as { name: unknown; file: unknown }[];
      const main = databases.find((entry) => entry.name === "main")?.file;
      if (typeof main !== "string" || !isAbsolute(main)) throw new SupervisionError("STATE");
      const aliases = new Set([requestedPath, main]);
      aliases.delete(path);
      for (const alias of aliases) confirmProfile(before, observeProfile(alias));

      // Aliases of the same directory and database share one decision.
      // On macOS the creation time also distinguishes a recycled inode.
      const profileId = physicalProfileId(before);

      const transaction = database.transaction(() => {
        const result = run(database, profileId, directory);
        confirmProfile(before, observeProfile(path));
        for (const alias of aliases) confirmProfile(before, observeProfile(alias));
        return result;
      });
      return readonly ? transaction.deferred() : transaction.immediate();
    } finally {
      database.close();
    }
  } catch (error) {
    if (error instanceof SupervisionError) throw error;
    // SQLite and filesystem errors can include database paths or row data.
    throw new SupervisionError("STATE");
  }
}

function readRow(database: Database.Database, key: Key): DecisionRow | undefined {
  return database
    .prepare(
      `SELECT revision, status, evidence_id, deadline_ms, max_restarts, max_tokens
       FROM main.chat_supervision_decisions WHERE profile_id = ? AND session_id = ? AND task_id = ?`,
    )
    .get(...key) as DecisionRow | undefined;
}

function positiveStored(value: unknown): value is bigint {
  return typeof value === "bigint" && value > 0n && value <= maxInteger;
}

function projectDecision(
  database: Database.Database,
  target: ChatSupervisionTarget,
  row: DecisionRow | undefined,
  evidence: () => string | undefined = () => supervisionEvidence(database, target),
  profileRootConflict = false,
): ChatSupervisionDecision {
  if (!row) return { status: "absent" };
  const { revision, status } = row;
  if (typeof revision !== "string" || !revisionPattern.test(revision))
    throw new SupervisionError("STATE");
  if (status === "paused" || status === "cancelled" || status === "revoked")
    return { status, revision };
  if (
    status !== "enabled" ||
    typeof row.evidence_id !== "string" ||
    !digestPattern.test(row.evidence_id) ||
    !positiveStored(row.deadline_ms) ||
    !positiveStored(row.max_restarts) ||
    !positiveStored(row.max_tokens)
  )
    throw new SupervisionError("STATE");
  const deadlineMs = Number(row.deadline_ms);
  if (deadlineMs <= Date.now()) return { status: "blocked", revision, reason: "expired" };
  if (profileRootConflict) return { status: "blocked", revision, reason: "profile_root" };
  if (row.evidence_id !== evidence()) return { status: "blocked", revision, reason: "evidence" };
  if (deadlineMs <= Date.now()) return { status: "blocked", revision, reason: "expired" };
  return {
    status,
    revision,
    limits: {
      deadlineMs,
      maxRestarts: Number(row.max_restarts),
      maxTokens: Number(row.max_tokens),
    },
  };
}

function hasTable(database: Database.Database, name: string): boolean {
  const kind = database
    .prepare("SELECT type FROM pragma_table_list WHERE schema = 'main' AND name = ? COLLATE NOCASE")
    .pluck()
    .get(name);
  if (kind === undefined) return false;
  if (kind !== "table") throw new SupervisionError("STATE");
  return true;
}

export function readChatSupervisionDecision(
  environment: Environment,
  target: ChatSupervisionTarget,
): ChatSupervisionDecision {
  checkedTarget(target);
  return (
    withProfile(environment, true, (database, profileId): ChatSupervisionDecision => {
      if (!hasTable(database, "chat_supervision_decisions")) return { status: "absent" };
      return projectDecision(
        database,
        target,
        readRow(database, [profileId, target.sessionId, target.taskId]),
      );
    }) ?? { status: "absent" }
  );
}

function nextDecision(
  database: Database.Database,
  target: ChatSupervisionTarget,
  change: ChatSupervisionChange,
): DecisionRow {
  const revision = randomUUID();
  if (change.action !== "enable") {
    return {
      revision,
      status: denial[change.action],
      evidence_id: null,
      deadline_ms: null,
      max_restarts: null,
      max_tokens: null,
    };
  }
  const evidence = supervisionEvidence(database, target);
  if (!evidence) throw new SupervisionError("EVIDENCE");
  const { deadlineMs, maxRestarts, maxTokens } = change.limits;
  return {
    revision,
    status: "enabled",
    evidence_id: evidence,
    deadline_ms: BigInt(deadlineMs),
    max_restarts: BigInt(maxRestarts),
    max_tokens: BigInt(maxTokens),
  };
}

function claim(lease: ChatEffects): string | null {
  try {
    return lease.claim().pending;
  } catch (error) {
    if (error instanceof Error && error.message === "CHAT_SESSION_BUSY")
      throw new SupervisionError("BUSY");
    throw error;
  }
}

function storeDecision(
  database: Database.Database,
  key: Key,
  next: DecisionRow,
  expectedRevision: string | null,
): void {
  const { changes } = database
    .prepare(
      `INSERT INTO chat_supervision_decisions
       (profile_id, session_id, task_id, revision, status, evidence_id, deadline_ms, max_restarts, max_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (profile_id, session_id, task_id) DO UPDATE SET
         revision = excluded.revision, status = excluded.status, evidence_id = excluded.evidence_id,
         deadline_ms = excluded.deadline_ms, max_restarts = excluded.max_restarts,
         max_tokens = excluded.max_tokens
       WHERE chat_supervision_decisions.revision = ?`,
    )
    .run(
      ...key,
      next.revision,
      next.status,
      next.evidence_id,
      next.deadline_ms,
      next.max_restarts,
      next.max_tokens,
      expectedRevision,
    );
  if (changes !== 1) throw new SupervisionError("STATE");
}

export function recordChatSupervisionDecision(
  environment: Environment,
  target: ChatSupervisionTarget,
  change: ChatSupervisionChange,
): ChatSupervisionDecision {
  checkedTarget(target);
  checkedChange(change);
  const decision = withProfile(environment, false, (database, profileId) =>
    writeDecision(database, profileId, target, change),
  );
  if (!decision) throw new SupervisionError("STATE");
  return decision;
}

function writeDecision(
  database: Database.Database,
  profileId: string,
  target: ChatSupervisionTarget,
  change: ChatSupervisionChange,
  validateEvidence?: () => void,
): ChatSupervisionDecision {
  const key = [profileId, target.sessionId, target.taskId] as const;
  const previous = readRow(database, key);
  if ((previous?.revision ?? null) !== change.expectedRevision) throw new SupervisionError("STALE");
  if (previous?.status === "cancelled") throw new SupervisionError("CANCELLED");

  // Adopt the same PID/fence as manual chat, inside the outer writer
  // transaction. The decision and release are both subject to rollback.
  const lease = new ChatEffects(database, target.sessionId);
  const pending = claim(lease);
  // A persisted decision can be withdrawn even after the task's
  // evidence is gone. An initial denial still names a live pending ID.
  if ((!previous || change.action === "enable") && pending !== target.taskId)
    throw new SupervisionError("EVIDENCE");
  validateEvidence?.();
  const next = nextDecision(database, target, change);
  storeDecision(database, key, next, change.expectedRevision);
  lease.release(false, pending);
  if (!isDeepStrictEqual(readRow(database, key), next)) throw new SupervisionError("STATE");

  const result = projectDecision(database, target, next);
  if (result.status === "blocked")
    throw new SupervisionError(result.reason === "expired" ? "INVALID" : "EVIDENCE");
  return result;
}

export interface ChatSupervisionContext {
  readonly cwd: string;
  readonly observe: () =>
    | {
        readonly contractDigest: string | null;
        readonly contextIdentity: string;
      }
    | undefined;
}

export interface ChatSupervisionSelection extends ChatSupervisionContext {
  readonly sessionId: string;
  readonly reference?: string;
}

type Availability = "absent" | "active" | "eligible" | "opaque" | "inconclusive";

export interface ChatSupervisionInspection {
  readonly availability: Availability;
  readonly reason?: "snapshot" | "profile_root";
  readonly task?: string;
  readonly decision: ChatSupervisionDecision;
}

interface PendingRow {
  readonly task: unknown;
  readonly reserved: bigint;
  readonly pid: unknown;
  readonly holder: bigint;
}

function pendingEffect(
  database: Database.Database,
  sessionId: string,
  includeUnreserved = false,
): PendingRow | undefined {
  if (!hasTable(database, "chat_effects")) return undefined;
  return database
    .prepare(
      `SELECT CASE WHEN typeof(pending) = 'text' AND octet_length(pending) BETWEEN 1 AND 128
                  THEN pending END AS task,
             pending IS NOT NULL AS reserved,
             pid, CASE WHEN holder IS NULL THEN 0 WHEN typeof(holder) = 'text'
                          AND length(trim(holder)) > 0 THEN 1 ELSE -1 END AS holder
      FROM main.chat_effects WHERE session_id = ?${includeUnreserved ? "" : " AND pending IS NOT NULL"}`,
    )
    .get(sessionId) as PendingRow | undefined;
}

function ownerAvailability(row: PendingRow): "idle" | "active" | "inconclusive" {
  const { pid, holder } = row;
  if (pid === null && holder === 0n) return "idle";
  if (holder !== 1n || typeof pid !== "bigint" || pid <= 0n || pid > 2147483647n)
    return "inconclusive";
  try {
    process.kill(Number(pid), 0);
    return "active";
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH"
      ? "idle"
      : "inconclusive";
  }
}

const referencePattern = /^[a-f0-9]{64}(?:\.[a-f0-9]{64})?$/u;

function checkSelection(selection: ChatSupervisionSelection) {
  if (
    !validSessionId(selection.sessionId) ||
    (selection.reference !== undefined && !referencePattern.test(selection.reference))
  )
    throw new SupervisionError("INVALID");
}

function referenceFor(profileId: string, sessionId: string, taskId: string): string {
  return createHash("sha256")
    .update("supervision-task\0")
    .update(JSON.stringify([profileId, sessionId, taskId]))
    .digest("hex");
}

function selectedTask(
  database: Database.Database,
  profileId: string,
  selection: ChatSupervisionSelection,
  current: string | undefined,
  hasDecisions: boolean,
): string | undefined {
  const base = selection.reference?.split(".", 1)[0];
  if (
    base === undefined ||
    (current && referenceFor(profileId, selection.sessionId, current) === base)
  )
    return current;
  if (!hasDecisions) return undefined;
  // A settled task can still have a decision the operator needs to withdraw.
  database.function("lohra_supervision_task", (id: string) =>
    referenceFor(profileId, selection.sessionId, id),
  );
  const matches = database
    .prepare(
      `SELECT task_id FROM main.chat_supervision_decisions
     WHERE profile_id = ? AND session_id = ? AND lohra_supervision_task(task_id) = ? LIMIT 2`,
    )
    .pluck()
    .all(profileId, selection.sessionId, base);
  const task = matches[0];
  if (
    matches.length > 1 ||
    (task !== undefined && (typeof task !== "string" || !validSessionId(task)))
  )
    throw new SupervisionError("STATE");
  return task;
}

function effectTask(row: PendingRow | undefined, sessionId: string): string | undefined {
  return typeof row?.task === "string" && row.task !== sessionId && validSessionId(row.task)
    ? row.task
    : undefined;
}

function evidenceReference(reference: string, evidence: string): string {
  return (
    reference +
    "." +
    createHash("sha256").update(reference).update("\0").update(evidence).digest("hex")
  );
}

const absent: ChatSupervisionInspection = {
  availability: "absent",
  decision: { status: "absent" },
};

function inspectProfile<T>(
  environment: Environment,
  run: (database: Database.Database, profileId: string, directory: BigIntStats) => T,
): T | undefined {
  try {
    const requestedPath = resolve(stateDatabasePath(environment));
    const requestedFile = lstatSync(requestedPath, { bigint: true, throwIfNoEntry: false });
    if (!requestedFile) return undefined;

    const path = join(realpathSync.native(dirname(requestedPath)), basename(requestedPath));
    const before = observeProfile(path);
    if (!sameEntry(requestedFile, before.file)) throw new ChatSupervisionSnapshotUnavailable();
    const profileId = physicalProfileId(before);
    const aliases = new Set([path, requestedPath]);
    function confirm(captured?: ProfileLocation) {
      try {
        if (captured) confirmProfile(before, captured);
        for (const alias of aliases) confirmProfile(before, observeProfile(alias));
      } catch {
        throw new ChatSupervisionSnapshotUnavailable();
      }
    }
    const result = withChatSupervisionSnapshot(path, (database, original) => {
      confirm({ directory: original.directory, file: original.main });
      return run(database, profileId, before.directory);
    });
    confirm();
    return result;
  } catch (error) {
    if (error instanceof ChatSupervisionSnapshotUnavailable) throw error;
    throw new SupervisionError("STATE");
  }
}

function sharesDirectory(directory: BigIntStats, root: string): boolean {
  const current = statSync(root, { bigint: true, throwIfNoEntry: false });
  return current?.isDirectory() === true && sameEntry(directory, current);
}

// SQLite may create or remove its own sidecars in the profile directory.
// Reject before opening a writer if that directory supports the task proof.
function checkEnableDirectory(environment: Environment, selection: ChatSupervisionSelection) {
  try {
    const local = statSync(dirname(resolve(stateDatabasePath(environment))), {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (local && sharesDirectory(local, selection.cwd)) throw new SupervisionError("PROFILE_ROOT");
    const conflict = inspectProfile(environment, (database, profileId, directory) => {
      if (!hasTable(database, "chat_supervision_decisions")) return false;
      const { sessionId, cwd } = selection;
      const current = effectTask(pendingEffect(database, sessionId), sessionId);
      const taskId = selectedTask(database, profileId, selection, current, true);
      if (taskId === undefined) return false;
      return (
        inspectSupervisionEvidence(
          database,
          { sessionId, taskId, cwd, contractDigest: null },
          (root) => sharesDirectory(directory, root),
        ).kind === "profile_root"
      );
    });
    if (conflict) throw new SupervisionError("PROFILE_ROOT");
  } catch (error) {
    if (error instanceof SupervisionError) throw error;
    throw new SupervisionError("STATE");
  }
}

function unselectedAvailability(
  selection: ChatSupervisionSelection,
  row: PendingRow | undefined,
  current: string | undefined,
): Availability {
  if (!row) return "absent";
  if (selection.reference === undefined) {
    const owner = ownerAvailability(row);
    if (owner !== "idle") return owner;
  }
  return row.reserved === 1n && current === undefined ? "inconclusive" : "absent";
}

export function inspectChatSupervision(
  environment: Environment,
  selection: ChatSupervisionSelection,
): ChatSupervisionInspection {
  checkSelection(selection);
  try {
    return (
      inspectProfile(environment, (database, profileId, directory): ChatSupervisionInspection => {
        const { sessionId, cwd } = selection;
        const hasDecisions = hasTable(database, "chat_supervision_decisions");
        const effect = pendingEffect(database, sessionId, true);
        const current = effectTask(effect, sessionId);
        const taskId = selectedTask(database, profileId, selection, current, hasDecisions);
        if (taskId === undefined)
          return { ...absent, availability: unselectedAvailability(selection, effect, current) };

        const target = { sessionId, taskId, cwd, contractDigest: null };
        const reference = referenceFor(profileId, sessionId, taskId);
        const row = hasDecisions ? readRow(database, [profileId, sessionId, taskId]) : undefined;
        const owner = effect && taskId === current ? ownerAvailability(effect) : "absent";
        const context = owner === "idle" && hasDecisions ? selection.observe() : undefined;
        const evidence =
          owner === "idle" && hasDecisions
            ? inspectSupervisionEvidence(database, { ...target, ...context }, (root) =>
                sharesDirectory(directory, root),
              )
            : undefined;
        const conflict = evidence?.kind === "profile_root";
        const kind = context ? evidence?.kind : undefined;
        const id = context && evidence?.kind === "eligible" ? evidence.id : undefined;
        const ready = kind === "eligible" || kind === "opaque" ? kind : "inconclusive";
        const availability = owner === "idle" ? ready : owner;
        return {
          availability,
          ...(conflict ? { reason: "profile_root" as const } : {}),
          task: id ? evidenceReference(reference, id) : reference,
          decision: projectDecision(database, target, row, () => id, conflict),
        };
      }) ?? absent
    );
  } catch (error) {
    if (!(error instanceof ChatSupervisionSnapshotUnavailable)) throw error;
    return { ...absent, availability: "inconclusive", reason: "snapshot" };
  }
}

export function changeChatSupervision(
  environment: Environment,
  selection: ChatSupervisionSelection & { readonly reference: string },
  change: ChatSupervisionChange,
): ChatSupervisionDecision {
  checkSelection(selection);
  checkedChange(change);
  if (change.action === "enable") checkEnableDirectory(environment, selection);
  const decision = withProfile(
    environment,
    false,
    (database, profileId, directory) => {
      if (!hasTable(database, "chat_supervision_decisions")) throw new SupervisionError("STATE");
      const { sessionId, cwd, reference } = selection;
      const current = effectTask(pendingEffect(database, sessionId), sessionId);
      const taskId = selectedTask(database, profileId, selection, current, true);
      if (taskId === undefined) throw new SupervisionError("EVIDENCE");
      const target = { sessionId, taskId, cwd, contractDigest: null };
      if (change.action !== "enable") return writeDecision(database, profileId, target, change);

      const context = selection.observe();
      const scoped = { ...target, ...context };
      const confirm = () => {
        const evidence = inspectSupervisionEvidence(database, scoped, (root) =>
          sharesDirectory(directory, root),
        );
        if (evidence.kind === "profile_root") throw new SupervisionError("PROFILE_ROOT");
        if (
          !context ||
          evidence.kind !== "eligible" ||
          evidenceReference(referenceFor(profileId, sessionId, taskId), evidence.id) !==
            reference ||
          !isDeepStrictEqual(context, selection.observe())
        )
          throw new SupervisionError("EVIDENCE");
      };
      const result = writeDecision(database, profileId, scoped, change, confirm);
      confirm();
      return result;
    },
    (directory) => {
      if (change.action === "enable" && sharesDirectory(directory, selection.cwd))
        throw new SupervisionError("PROFILE_ROOT");
    },
  );
  if (!decision) throw new SupervisionError("STATE");
  return decision;
}
