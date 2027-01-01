import { randomUUID } from "node:crypto";
import { types } from "node:util";
import type Database from "better-sqlite3";

import { MAX_PROFILE_CAPACITY, resolveProfileCapacity } from "../config/profile-capacity.js";
import { MAX_CAPACITY_QUEUE, validCapacityId } from "../orchestration/capacity-policy.js";
import {
  agreement,
  check,
  control,
  digest,
  immediate,
  InvalidCapacityState,
  origins,
  producers,
  rootOrigin,
  validUuid,
  type Agreement,
} from "./capacity-agreement.js";
import { capacityOwnerPresence, type CapacityExecution } from "./capacity-recovery.js";
import { CapacityRepository, type CapacityOptions } from "./capacity-repository.js";

export interface CapacityProfile {
  readonly revision: number;
  readonly ceiling: number | null;
  readonly producers: number;
  readonly queued: number;
  readonly reserved: number;
  readonly active: number;
  readonly uncertain: number;
}

export interface CapacityChange {
  apply(configured: unknown, prioritySessions?: readonly string[]): void;
  release(): boolean;
}

export interface CapacityProducer {
  readonly repo: CapacityRepository;
  readonly origin: string;
  assertCurrent(): void;
  close(): boolean;
}

interface ObservedOperation extends CapacityExecution {
  readonly expires_ms: number;
  readonly origin: string;
  readonly valid: number;
}

/** Só uma inscrição da #1327 pode existir sem PID, escopo e recibo.
 * A primeira transição exige repouso, então esse caso termina na revisão zero. */
function validateEvidence(row: ObservedOperation, revision: number): void {
  check(row.valid === 1 && validUuid(row.holder) && validUuid(row.tag));
  const { owner_pid, executor_scope, receipt_hash, phase, uncertainty } = row;
  const legacy = owner_pid === null && executor_scope === null && receipt_hash === null;
  if (legacy) check(revision === 0);
  else {
    check(
      owner_pid !== null && Number.isInteger(owner_pid) && owner_pid > 0 && owner_pid <= 2147483647,
    );
    check(executor_scope === "external" || executor_scope === "process");
  }
  if (phase === "queued" || phase === "reserved") {
    check(receipt_hash === null && (uncertainty === null || uncertainty === "renewal-failed"));
    return;
  }
  check(["active", "uncertain"].includes(phase));
  if (!legacy) check(receipt_hash !== null && /^[a-f0-9]{64}$/u.test(receipt_hash));
  if (phase === "active") check(uncertainty === null);
  else check(legacy || uncertainty !== null);
}

function snapshot(db: Database.Database): CapacityProfile | null {
  const profile = agreement(db);
  const current = control(db, false);
  const count = producers(db, profile?.revision, false);
  // Limite por campo antes de materializar no JS. Preservar a distinção
  // entre NULL legítimo e texto inválido (inclusive NUL embutido).
  const rows = db
    .prepare(
      `SELECT generation, expires_ms, owner_pid, renewals,
      CASE WHEN length(CAST(phase AS BLOB))<=9 THEN phase END AS phase,
      CASE WHEN length(CAST(origin AS BLOB))=64 THEN origin END AS origin,
      CASE WHEN length(CAST(holder AS BLOB))=36 THEN holder END AS holder,
      CASE WHEN length(CAST(tag AS BLOB))=36 THEN tag END AS tag,
      CASE WHEN executor_scope IS NULL THEN NULL WHEN length(CAST(executor_scope AS BLOB))<=8
        THEN executor_scope ELSE '' END AS executor_scope,
      CASE WHEN receipt_hash IS NULL THEN NULL WHEN length(CAST(receipt_hash AS BLOB))=64
        THEN receipt_hash ELSE '' END AS receipt_hash,
      CASE WHEN uncertainty IS NULL THEN NULL WHEN length(CAST(uncertainty AS BLOB))<=20
        THEN uncertainty ELSE '' END AS uncertainty,
      (length(CAST(id AS BLOB))=64 AND length(id)=64 AND id NOT GLOB '*[^a-f0-9]*'
       AND kind IN ('http','tool') AND renewals BETWEEN 0 AND 120
       AND (executor_scope IS NULL OR executor_scope='external' OR kind='tool')
       AND (uncertainty IS NULL OR uncertainty IN ('expired','renewal-failed','cleanup-unconfirmed','owner-gone'))
       AND NOT EXISTS (SELECT 1 FROM capacity_producers p WHERE p.holder=op.holder AND p.owner_pid<>op.owner_pid)
      ) AS valid
      FROM capacity_operations op LIMIT ?`,
    )
    .safeIntegers(false)
    .all(MAX_CAPACITY_QUEUE + MAX_PROFILE_CAPACITY + 1) as ObservedOperation[];
  if (!profile) {
    check(!rows.length && !count);
    return null;
  }
  const { ceiling, revision, generation, observed_ms } = profile;
  if (current) check(current.fence >= revision + (current.holder === null ? 0 : 1));
  else check(revision === 0 && count === 0);
  const counts = { queued: 0, reserved: 0, active: 0, uncertain: 0 };
  const waiting = new Set<string>();
  for (const row of rows) {
    validateEvidence(row, revision);
    check(
      Number.isSafeInteger(row.generation) && row.generation >= 1 && row.generation <= generation,
    );
    check(Number.isSafeInteger(row.expires_ms) && row.expires_ms >= 1);
    check(/^[a-f0-9]{64}$/u.test(row.origin));
    counts[row.phase]++;
    if (row.phase === "queued" && row.uncertainty === null && row.expires_ms > observed_ms)
      waiting.add(row.origin);
  }
  const normal = origins(profile.normal);
  const priority = origins(profile.priority);
  if (revision > 0) {
    const granted = new Set(origins(profile.priority_origins));
    check(normal.every((id) => !granted.has(id)) && priority.every((id) => granted.has(id)));
  }
  const rotation = [...normal, ...priority];
  check(rotation.length === waiting.size && rotation.every((id) => waiting.has(id)));
  check(ceiling !== null || !rows.length);
  check(counts.queued <= MAX_CAPACITY_QUEUE && rows.length - counts.queued <= (ceiling ?? 0));
  return Object.freeze({ ceiling, revision, producers: count, ...counts });
}

/** Apenas fases registradas. Não sonda PIDs, consulta o relógio ou projeta
 * expirações. Uma transação de leitura fixa o mesmo commit para todas as tabelas. */
export function readCapacityProfile(db: Database.Database): CapacityProfile | null {
  if (db.inTransaction) throw new Error("CAPACITY_TRANSACTION");
  try {
    return db.transaction(() => snapshot(db)).deferred();
  } catch (error) {
    if (error instanceof InvalidCapacityState) throw error;
    throw new Error("CAPACITY_UNAVAILABLE", { cause: error });
  }
}

function verify(
  profile: Agreement | undefined,
  ceiling: number | null | undefined,
  revision: number | undefined,
) {
  if (profile?.ceiling !== ceiling || (revision !== undefined && profile?.revision !== revision))
    throw new Error("CAPACITY_LIMIT_CONFLICT");
}

function priorityList(salt: string, sessions: readonly string[], limit: number | null) {
  // Não executar código de entrada durante a cópia. Em uma lista comum,
  // length é um dado próprio e os descritores não executam getters.
  check(!types.isProxy(sessions) && Array.isArray(sessions));
  const size = sessions.length;
  check(size <= MAX_CAPACITY_QUEUE && (limit !== null || size === 0));
  const ids = new Set<string>();
  for (let i = 0; i < size; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(sessions, i);
    check(descriptor !== undefined && Object.hasOwn(descriptor, "value"));
    const root: unknown = descriptor.value;
    check(typeof root === "string");
    ids.add(digest(rootOrigin(salt, root)));
  }
  const encoded = [...ids].join(",");
  check(origins(encoded).length === size);
  return encoded;
}

function replace(
  db: Database.Database,
  previous: Agreement | undefined,
  ceiling: number | null,
  priorities: string,
): void {
  if (
    db.prepare("SELECT 1 FROM capacity_operations LIMIT 1").get() ||
    producers(db, previous?.revision, true) !== 0
  )
    throw new Error("CAPACITY_BUSY");
  if (!previous) {
    check(
      db
        .prepare(
          `INSERT INTO capacity_profile(singleton,ceiling,revision,priority_origins)
      VALUES (1,?,1,?)`,
        )
        .run(ceiling, priorities).changes === 1,
    );
    return;
  }
  check(previous.revision < Number.MAX_SAFE_INTEGER);
  check(previous.normal === "" && previous.priority === "");
  check(
    db
      .prepare(
        `UPDATE capacity_profile SET ceiling=?, revision=revision+1,
    priority_origins=?, streak=0 WHERE singleton=1 AND revision=? AND ceiling IS ?`,
      )
      .run(ceiling, priorities, previous.revision, previous.ceiling).changes === 1,
  );
}

/** Autoridade exclusiva do operador local. A preparação não bloqueia novas
 * sessões. A última decisão acontece com os produtores e as vagas sob lock. */
export function prepareCapacityChange(
  db: Database.Database,
  expected: CapacityProfile | number | null | undefined,
): CapacityChange {
  const holder = randomUUID();
  const observed = typeof expected === "object" && expected !== null;
  const ceiling = observed ? expected.ceiling : expected;
  const expectedRevision = observed ? expected.revision : undefined;
  const { fence, previous, salt } = immediate(db, () => {
    const previous = agreement(db);
    verify(previous, ceiling, expectedRevision);
    const current = control(db, !previous?.revision);
    check(current !== undefined && current.fence < Number.MAX_SAFE_INTEGER);
    if (current.owner_pid !== null && capacityOwnerPresence(current.owner_pid) !== "owner-gone")
      throw new Error("CAPACITY_BUSY");
    const fence = current.fence + 1;
    check(
      db
        .prepare(
          `UPDATE capacity_control SET fence=?, holder=?, owner_pid=?
      WHERE singleton=1 AND fence=? AND holder IS ?`,
        )
        .run(fence, holder, process.pid, current.fence, current.holder).changes === 1,
    );
    return { fence, previous, salt: current.salt };
  });

  const release = () =>
    db
      .prepare(
        `UPDATE capacity_control SET holder=NULL, owner_pid=NULL
      WHERE singleton=1 AND holder=? AND owner_pid=? AND fence=?`,
      )
      .run(holder, process.pid, fence).changes === 1;

  return Object.freeze({
    release: () => immediate(db, release),
    apply(configured: unknown, prioritySessions: readonly string[] = []) {
      const limit = resolveProfileCapacity(configured);
      const priorities = priorityList(salt, prioritySessions, limit);
      immediate(db, () => {
        const current = control(db, false);
        if (
          current?.holder !== holder ||
          current.owner_pid !== process.pid ||
          current.fence !== fence ||
          current.salt !== salt
        )
          throw new Error("CAPACITY_CHANGE_STALE");
        const profile = agreement(db);
        verify(profile, ceiling, previous?.revision);
        if (profile?.priority_origins !== previous?.priority_origins)
          throw new Error("CAPACITY_LIMIT_CONFLICT");
        replace(db, profile, limit, priorities);
        check(release());
      });
    },
  });
}

export function openCapacityProducer(
  db: Database.Database,
  configured: unknown,
  rootSessionId: string,
  options: Pick<CapacityOptions, "now" | "ttlMs"> = {},
): CapacityProducer {
  check(validCapacityId(rootSessionId));
  const { now, ttlMs } = options;
  const repo = new CapacityRepository(
    db,
    configured,
    {
      ...(now === undefined ? {} : { now }),
      ...(ttlMs === undefined ? {} : { ttlMs }),
    },
    rootSessionId,
  );
  const origin = repo.boundOrigin;
  check(origin !== null);
  return Object.freeze({
    repo,
    origin,
    close: () => repo.close(),
    assertCurrent() {
      repo.assertCurrent();
    },
  });
}
