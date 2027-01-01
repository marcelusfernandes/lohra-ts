import { isDeepStrictEqual } from "node:util";

import { stringifyJsonPreservingNumbers as stringify } from "../serialization/json-numbers.js";
import {
  decodeDecisions,
  encodeDecisions,
  validatedEntry,
  type ResumeDecisions,
  type ResumeEntry,
} from "./resume-identity.js";
import {
  isRecord,
  MAX_PAUSE_BYTES,
  MAX_RECORD_BYTES,
  readResumePayload,
  ResumeInputError,
} from "./resume-identity-json.js";
import { isLegacyPause } from "./resume-record-legacy.js";
import { compareResumeIdentities } from "./resume-comparison.js";
import type { OwnershipStore } from "./service.js";

export type { ResumeEntry };
export { MAX_RECORD_BYTES };

type Refusal =
  | "missing_run"
  | "invalid_record"
  | "invalid_proposal"
  | "conflict"
  | "limit"
  | "ownership"
  | "storage";
export type ResumeRecordResult =
  | ({ readonly status: "ok" } & ResumeDecisions)
  | { readonly status: "absent" | "unknown_version" }
  | { readonly status: "refused"; readonly reason: Refusal };

export class ResumeRecordError extends Error {
  constructor(readonly reason: Refusal) {
    super(reason);
  }
}

function refusal(error: unknown): ResumeRecordResult {
  if (error instanceof ResumeInputError) {
    if (error.reason === "version") return { status: "unknown_version" };
    return { status: "refused", reason: error.reason === "limit" ? "limit" : "invalid_record" };
  }
  // Mensagens do driver (inclusive RAISE de triggers) podem conter material privado.
  return {
    status: "refused",
    reason: error instanceof ResumeRecordError ? error.reason : "storage",
  };
}

function bounded(value: unknown, limit: number): string {
  const raw = stringify(value);
  if (Buffer.byteLength(raw) > limit) throw new ResumeRecordError("limit");
  return raw;
}

function payload(raw: unknown): Readonly<Record<string, unknown>> {
  if (raw === null) return {};
  const parsed = readResumePayload(raw);
  if (!isRecord(parsed)) throw new ResumeRecordError("invalid_record");
  return parsed;
}

function decisions(
  runId: string,
  pause: Readonly<Record<string, unknown>>,
): ResumeDecisions | null {
  if (!Object.hasOwn(pause, "resume_record")) return null;
  return decodeDecisions(runId, pause.resume_record);
}

/** O resumo novo continua a vir de registrationPayload/pausePayloadOf.
 * Somente a chave reservada vem da linha atual, lida sob a mesma transação.
 * Quem substitui o resumo não pode criar, remover ou promover uma decisão. */
export function carryResumeRecord(
  runId: string,
  before: unknown,
  after: string | null,
): string | undefined {
  // undefined delega ao formato legado, sem modificação de bytes.
  // Não reserializar nem exigir JSON válido de resumos legados. Uma chave
  // escapada também precisa passar pelo leitor com detecção de duplicatas.
  const candidate = (raw: unknown) => typeof raw === "string" && /resume_record|\\u/u.test(raw);
  const previous = candidate(before) && !isLegacyPause(before) ? payload(before) : {};
  const stored = decisions(runId, previous);
  if (!stored && (!candidate(after) || isLegacyPause(after))) return undefined;
  const next = payload(after);
  if (
    Object.hasOwn(next, "resume_record") &&
    !isDeepStrictEqual(next.resume_record, previous.resume_record)
  )
    throw new ResumeRecordError("conflict");
  if (!stored) return undefined;
  if (
    Array.isArray(previous.pivots) &&
    Object.hasOwn(next, "pivots") &&
    (!Array.isArray(next.pivots) ||
      !isDeepStrictEqual(previous.pivots, next.pivots.slice(0, previous.pivots.length)))
  )
    throw new ResumeRecordError("conflict");
  const pivots = Object.hasOwn(previous, "pivots") ? { pivots: previous.pivots } : {};
  return bounded({ ...pivots, ...next, resume_record: previous.resume_record }, MAX_PAUSE_BYTES);
}

export function readResumeRecord(store: OwnershipStore, runId: string): ResumeRecordResult {
  try {
    const row = store.repository.getRunState(runId);
    if (!row) throw new ResumeRecordError("missing_run");
    return resumeRecordFromPayload(runId, row.pause_payload_json);
  } catch (error) {
    return refusal(error);
  }
}

/** A prévia já tem uma linha. Uma segunda consulta poderia trazer o registro
 * de outra aquisição junto com a especificação e os argumentos anteriores. */
export function resumeRecordFromPayload(runId: string, raw: unknown): ResumeRecordResult {
  try {
    if (isLegacyPause(raw)) return { status: "absent" };
    const current = decisions(runId, payload(raw));
    return current ? { status: "ok", ...current } : { status: "absent" };
  } catch (error) {
    return refusal(error);
  }
}

function sameEntry(a: ResumeEntry, b: ResumeEntry): boolean {
  return (
    a.attempt === b.attempt &&
    a.reason === b.reason &&
    compareResumeIdentities(a.identity, b.identity).status === "equivalent"
  );
}

function transition(
  current: ResumeDecisions,
  action: "prepare" | "confirm",
  entry: ResumeEntry,
): ResumeDecisions {
  const { confirmed, pending } = current;
  if (pending) {
    if (!sameEntry(pending, entry)) throw new ResumeRecordError("conflict");
    return action === "confirm" ? { confirmed: pending, pending: null } : current;
  }
  if (confirmed && sameEntry(confirmed, entry)) return current;
  if (action === "confirm" || (confirmed && entry.attempt <= confirmed.attempt))
    throw new ResumeRecordError("conflict");
  return { confirmed, pending: entry };
}

/** Chamado pelo repositório com a linha corrente, depois de tomar a trava. */
export function nextResumeRecord(
  runId: string,
  raw: unknown,
  action: "prepare" | "confirm",
  entry: ResumeEntry,
) {
  const pause = payload(raw);
  const prior = decisions(runId, pause) ?? { confirmed: null, pending: null };
  let candidate: ResumeEntry;
  try {
    candidate = validatedEntry(runId, entry);
  } catch {
    throw new ResumeRecordError("invalid_proposal");
  }
  const next = transition(prior, action, candidate);
  if (prior === next) return { result: prior, write: null };
  const record = encodeDecisions(next);
  bounded(record, MAX_RECORD_BYTES);
  return { result: next, write: bounded({ ...pause, resume_record: record }, MAX_PAUSE_BYTES) };
}

function change(
  store: OwnershipStore,
  runId: string,
  fence: number,
  action: "prepare" | "confirm",
  entry: ResumeEntry,
): ResumeRecordResult {
  try {
    const { holder } = store;
    const result = store.repository.changeResumeRecord(runId, action, entry, () => {
      const current = store.ownershipOf();
      if (current.holder !== holder || (current.fence !== 0 && current.fence !== fence))
        throw new ResumeRecordError("ownership");
      return { holder, fence, now: current.now };
    });
    return { status: "ok", ...result };
  } catch (error) {
    return refusal(error);
  }
}

export function prepareResumeRecord(
  store: OwnershipStore,
  runId: string,
  fence: number,
  entry: ResumeEntry,
): ResumeRecordResult {
  return change(store, runId, fence, "prepare", entry);
}

export function confirmResumeRecord(
  store: OwnershipStore,
  runId: string,
  fence: number,
  entry: ResumeEntry,
): ResumeRecordResult {
  return change(store, runId, fence, "confirm", entry);
}
