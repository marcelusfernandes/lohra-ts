import { randomUUID } from "node:crypto";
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
  type Agreement,
} from "./capacity-agreement.js";
import { capacityOwnerPresence, type CapacityStatus } from "./capacity-recovery.js";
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

interface ObservedOperation {
  readonly phase: CapacityStatus;
  readonly generation: number;
  readonly expires_ms: number;
  readonly origin: string;
  readonly valid: number;
  readonly eligible: number;
}

function snapshot(db: Database.Database): CapacityProfile | null {
  const profile = agreement(db);
  const current = control(db, false);
  const count = producers(db, profile?.revision, false);
  const rows = db
    .prepare(
      `SELECT phase, generation, expires_ms,
      CASE WHEN length(CAST(origin AS BLOB))=64 THEN origin END AS origin,
      uncertainty IS NULL AS eligible,
      (length(CAST(id AS BLOB))=64 AND id NOT GLOB '*[^a-f0-9]*'
       AND length(CAST(holder AS BLOB))=36 AND length(CAST(tag AS BLOB))=36
       AND kind IN ('http','tool') AND renewals BETWEEN 0 AND 120
       AND ((owner_pid IS NULL AND executor_scope IS NULL AND receipt_hash IS NULL)
         OR (owner_pid BETWEEN 1 AND 2147483647 AND executor_scope IN ('process','external')
         AND (executor_scope='external' OR kind='tool')
         AND (phase IN ('active','uncertain'))=(receipt_hash IS NOT NULL)
         AND (receipt_hash IS NULL OR (length(CAST(receipt_hash AS BLOB))=64
           AND receipt_hash NOT GLOB '*[^a-f0-9]*'))
         AND (phase!='uncertain' OR uncertainty IS NOT NULL)))
       AND (phase!='active' OR uncertainty IS NULL)
       AND (phase NOT IN ('queued','reserved') OR uncertainty IS NULL OR uncertainty='renewal-failed')
      ) AS valid
      FROM capacity_operations LIMIT ?`,
    )
    .safeIntegers(false)
    .all(MAX_CAPACITY_QUEUE + MAX_PROFILE_CAPACITY + 1) as ObservedOperation[];
  if (!profile) {
    check(!rows.length && !count);
    return null;
  }
  check(current !== undefined || (profile.revision === 0 && !count));
  const { ceiling, revision, generation, observed_ms } = profile;
  const counts = { queued: 0, reserved: 0, active: 0, uncertain: 0 };
  const waiting = new Set<string>();
  for (const row of rows) {
    check(row.valid === 1 && Object.hasOwn(counts, row.phase));
    check(
      Number.isSafeInteger(row.generation) && row.generation >= 1 && row.generation <= generation,
    );
    check(Number.isSafeInteger(row.expires_ms) && row.expires_ms >= 1);
    check(/^[a-f0-9]{64}$/u.test(row.origin));
    counts[row.phase]++;
    if (row.phase === "queued" && row.eligible && row.expires_ms > observed_ms)
      waiting.add(row.origin);
  }
  const rotation = [...origins(profile.normal), ...origins(profile.priority)];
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
  check(Array.isArray(sessions) && sessions.length <= MAX_CAPACITY_QUEUE);
  check(limit !== null || sessions.length === 0);
  const ids = new Set<string>();
  for (let i = 0; i < sessions.length; i++) {
    const root: unknown = sessions[i];
    check(typeof root === "string");
    ids.add(digest(rootOrigin(salt, root)));
  }
  check(ids.size === sessions.length);
  return [...ids].join(",");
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
