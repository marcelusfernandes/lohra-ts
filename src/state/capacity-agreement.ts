import { createHash, createHmac, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";

import { MAX_PROFILE_CAPACITY, resolveProfileCapacity } from "../config/profile-capacity.js";
import { MAX_CAPACITY_QUEUE, validCapacityId } from "../orchestration/capacity-policy.js";
import { capacityOwnerPresence } from "./capacity-recovery.js";

export interface Agreement {
  readonly ceiling: number | null;
  readonly generation: number;
  readonly observed_ms: number;
  readonly normal: string;
  readonly priority: string;
  readonly streak: number;
  readonly revision: number;
  readonly priority_origins: string;
}

interface Control {
  readonly salt: string;
  readonly fence: number;
  readonly holder: string | null;
  readonly owner_pid: number | null;
}

export interface ProducerBinding {
  readonly origin: string | null;
  readonly limit: number | null;
  readonly salt: string;
  readonly revision: number;
  readonly priorities: readonly string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export function validUuid(value: unknown): boolean {
  return typeof value === "string" && UUID.test(value);
}

export class InvalidCapacityState extends Error {}

export function check(valid: boolean): asserts valid {
  if (!valid) throw new InvalidCapacityState("CAPACITY_STATE_INVALID");
}

export function digest(id: string): string {
  check(validCapacityId(id));
  return createHash("sha256").update(id).digest("hex");
}

export function rootOrigin(salt: string, root: string): string {
  check(validCapacityId(root));
  return createHmac("sha256", salt).update(root).digest("hex");
}

/** Não confirmar uma autorização dentro de um savepoint reversível pelo chamador. */
export function immediate<T>(db: Database.Database, work: () => T): T {
  if (db.inTransaction) throw new Error("CAPACITY_TRANSACTION");
  return db.transaction(work).immediate();
}

export function origins(value: string): readonly string[] {
  check(typeof value === "string" && value.length <= 65 * MAX_CAPACITY_QUEUE);
  const list = value === "" ? [] : value.split(",");
  check(list.length <= MAX_CAPACITY_QUEUE && list.every((s) => /^[0-9a-f]{64}$/u.test(s)));
  check(new Set(list).size === list.length);
  return list;
}

export function agreement(db: Database.Database): Agreement | undefined {
  // A rotação antiga usa TEXT sem CHECK de tamanho. Recusar antes de
  // materializar no JS um valor arbitrariamente grande.
  const rows = db
    .prepare(
      `SELECT singleton, ceiling, generation, observed_ms, streak, revision,
    CASE WHEN length(CAST(normal AS BLOB))<=66560 THEN normal END AS normal,
    CASE WHEN length(CAST(priority AS BLOB))<=66560 THEN priority END AS priority,
    CASE WHEN length(CAST(priority_origins AS BLOB))<=66560 THEN priority_origins END AS priority_origins
    FROM capacity_profile LIMIT 2`,
    )
    .safeIntegers(false)
    .all() as (Agreement & { singleton: number })[];
  const [row] = rows;
  if (row) {
    check(rows.length === 1 && row.singleton === 1);
    check(
      row.ceiling === null ||
        (Number.isInteger(row.ceiling) && row.ceiling >= 1 && row.ceiling <= MAX_PROFILE_CAPACITY),
    );
    for (const value of [row.revision, row.generation, row.observed_ms, row.streak]) {
      check(Number.isSafeInteger(value) && value >= 0);
    }
    check(row.streak <= 2);
    const rotation = [...origins(row.normal), ...origins(row.priority)];
    check(rotation.length <= MAX_CAPACITY_QUEUE && new Set(rotation).size === rotation.length);
    const priorities = origins(row.priority_origins);
    check(row.revision > 0 || priorities.length === 0);
    if (row.ceiling === null)
      check(rotation.length === 0 && row.streak === 0 && priorities.length === 0);
  }
  return row;
}

export function control(
  db: Database.Database,
  revision: number,
  create = false,
): Control | undefined {
  const rows = db
    .prepare(
      `SELECT singleton,fence,owner_pid,
      CASE WHEN length(CAST(salt AS BLOB))=36 THEN salt END AS salt,
      CASE WHEN holder IS NULL THEN NULL WHEN length(CAST(holder AS BLOB))=36
        THEN holder ELSE '' END AS holder
      FROM capacity_control LIMIT 2`,
    )
    .safeIntegers(false)
    .all() as (Control & { singleton: number })[];
  const [row] = rows;
  if (row) {
    check(rows.length === 1 && row.singleton === 1);
    // Cada revisão consumiu ao menos uma posse. Se há uma em aberto,
    // o seu contador precisa estar adiante da última revisão aplicada.
    check(Number.isSafeInteger(row.fence) && row.fence >= revision);
    check(validUuid(row.salt));
    check((row.owner_pid === null) === (row.holder === null));
    if (row.owner_pid !== null) {
      check(row.holder !== null && validUuid(row.holder) && row.fence > revision);
      check(Number.isInteger(row.owner_pid) && row.owner_pid > 0 && row.owner_pid <= 2147483647);
    }
    return row;
  }
  if (!create) return undefined;
  check(revision === 0 && !db.prepare("SELECT 1 FROM capacity_producers LIMIT 1").get());
  const salt = randomUUID();
  check(
    db.prepare("INSERT INTO capacity_control(singleton,salt) VALUES(1,?)").run(salt).changes === 1,
  );
  return { salt, fence: 0, owner_pid: null, holder: null };
}

export function producers(
  db: Database.Database,
  revision: number | undefined,
  prune: boolean,
): number {
  const rows = db
    .prepare(
      `SELECT CASE WHEN length(CAST(holder AS BLOB))=36 THEN holder END AS holder,
      owner_pid,revision FROM capacity_producers LIMIT ?`,
    )
    .safeIntegers(false)
    .all(MAX_CAPACITY_QUEUE + 1) as { holder: string; owner_pid: number; revision: number }[];
  check(rows.length <= MAX_CAPACITY_QUEUE);
  const gone = new Map<number, boolean>();
  let count = 0;
  for (const row of rows) {
    check(row.revision === revision && validUuid(row.holder));
    const pid = row.owner_pid;
    check(Number.isInteger(pid) && pid > 0 && pid <= 2147483647);
    if (prune && !gone.has(pid)) gone.set(pid, capacityOwnerPresence(pid) === "owner-gone");
    if (gone.get(pid)) {
      check(
        db
          .prepare("DELETE FROM capacity_producers WHERE holder=? AND revision=? AND owner_pid=?")
          .run(row.holder, row.revision, pid).changes === 1,
      );
    } else count++;
  }
  return count;
}

export function joinProducer(
  db: Database.Database,
  configured: unknown,
  holder: string,
  root: string | undefined,
): ProducerBinding {
  const limit = resolveProfileCapacity(configured);
  return immediate(db, () => {
    const profile = agreement(db);
    resolveProfileCapacity(configured, profile?.ceiling);
    if (!profile) {
      check(!db.prepare("SELECT 1 FROM capacity_operations LIMIT 1").get());
      check(!db.prepare("SELECT 1 FROM capacity_producers LIMIT 1").get());
      // A API do host exige ativação prévia para ligar o teto. A API
      // original pode estabelecer o primeiro acordo como na #1327.
      if (root !== undefined && limit !== null) throw new Error("CAPACITY_LIMIT_CONFLICT");
      check(
        db.prepare("INSERT INTO capacity_profile(singleton,ceiling) VALUES (1,?)").run(limit)
          .changes === 1,
      );
    }
    const revision = profile?.revision ?? 0;
    if (root !== undefined && limit !== null && revision === 0)
      throw new Error("CAPACITY_LIMIT_CONFLICT");
    const current = control(db, revision, true);
    check(current !== undefined);
    const origin = root === undefined ? null : rootOrigin(current.salt, root);
    // O custo de sondar até 1.024 PIDs só é necessário quando falta
    // espaço ou o operador solicita uma transição.
    if (
      db.prepare("SELECT 1 FROM capacity_producers LIMIT 1 OFFSET ?").get(MAX_CAPACITY_QUEUE - 1) &&
      producers(db, revision, true) >= MAX_CAPACITY_QUEUE
    )
      throw new Error("CAPACITY_PRODUCERS_FULL");
    check(
      db
        .prepare("INSERT INTO capacity_producers(holder,owner_pid,revision) VALUES(?,?,?)")
        .run(holder, process.pid, revision).changes === 1,
    );
    return {
      origin,
      limit,
      revision,
      salt: current.salt,
      priorities: origins(profile?.priority_origins ?? ""),
    };
  });
}

export function assertProducer(
  db: Database.Database,
  holder: string,
  binding: ProducerBinding,
): void {
  if (
    !db
      .prepare(
        `SELECT 1 FROM capacity_producers WHERE holder=? AND revision=? AND owner_pid=?
        AND EXISTS(SELECT 1 FROM capacity_control WHERE singleton=1 AND salt=?)`,
      )
      .get(holder, binding.revision, process.pid, binding.salt)
  )
    throw new Error("CAPACITY_PRODUCER_STALE");
}

export function closeProducer(
  db: Database.Database,
  holder: string,
  binding: ProducerBinding,
): boolean {
  return immediate(db, () => {
    if (db.prepare("SELECT 1 FROM capacity_operations WHERE holder=? LIMIT 1").get(holder))
      throw new Error("CAPACITY_BUSY");
    return (
      db
        .prepare("DELETE FROM capacity_producers WHERE holder=? AND owner_pid=? AND revision=?")
        .run(holder, process.pid, binding.revision).changes === 1
    );
  });
}
