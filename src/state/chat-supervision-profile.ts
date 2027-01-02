import { createHash } from "node:crypto";
import { lstatSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import Database from "better-sqlite3";

import { stateDatabasePath } from "./connection.js";

type Environment = Readonly<Record<string, string | undefined>>;
type Fault =
  | "INVALID"
  | "STATE"
  | "STALE"
  | "EVIDENCE"
  | "CANCELLED"
  | "BUSY"
  | "PROFILE_ROOT"
  | "DECISION"
  | "BUDGET"
  | "ATTEMPT"
  | "FENCE"
  | "LOCAL_CONTRACT"
  | "LOCAL_RESULT"
  | "LOCAL_DEADLINE"
  | "LOCAL_INTERRUPTED";

export class SupervisionError extends Error {
  constructor(readonly fault: Fault) {
    super(
      fault === "BUSY"
        ? "CHAT_SESSION_BUSY"
        : fault === "FENCE"
          ? "CHAT_EFFECT_FENCE_LOST"
          : "CHAT_SUPERVISION_" + fault,
    );
  }
}

function profileError(error: unknown): never {
  if (error instanceof SupervisionError) throw error;
  // SQLite and filesystem errors can include database paths or row data.
  throw new SupervisionError("STATE");
}

export interface ProfileLocation {
  readonly directory: BigIntStats;
  readonly file: BigIntStats;
}

export function observeProfile(path: string): ProfileLocation {
  const directory = statSync(dirname(path), { bigint: true });
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!directory.isDirectory() || !file?.isFile() || file.size === 0n || file.nlink !== 1n)
    throw new SupervisionError("STATE");
  return { directory, file };
}

export function sameEntry(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    (process.platform !== "darwin" || left.birthtimeNs === right.birthtimeNs)
  );
}

export function confirmProfile(expected: ProfileLocation, current: ProfileLocation): void {
  if (!sameEntry(expected.directory, current.directory) || !sameEntry(expected.file, current.file))
    throw new SupervisionError("STATE");
}

export function physicalProfileId({ directory, file }: ProfileLocation): string {
  const birth = process.platform === "darwin" ? [directory.birthtimeNs, file.birthtimeNs] : [];
  return createHash("sha256")
    .update([directory.dev, directory.ino, file.dev, file.ino, ...birth].join(":"))
    .digest("hex");
}

interface LocalWriteWindow {
  readonly remainingMs: () => number;
  readonly checkDeadline?: () => void;
}

export interface OpenSupervisionProfile {
  readonly database: Database.Database;
  readonly id: string;
  readonly directory: BigIntStats;
  run<T>(operation: () => T): T;
  runLocalWrite<T>(operation: () => T, window: LocalWriteWindow): Promise<T>;
  close(): void;
}

export function openChatSupervisionProfile(
  environment: Environment,
  readonly: boolean,
  beforeOpen?: (directory: BigIntStats) => void,
): OpenSupervisionProfile | undefined {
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

      function confirm() {
        confirmProfile(before, observeProfile(path));
        for (const alias of aliases) confirmProfile(before, observeProfile(alias));
      }
      function transactionFor<T>(operation: () => T, check?: () => void) {
        if (database.inTransaction) throw new SupervisionError("STATE");
        confirm();
        return database.transaction(() => {
          const result = operation();
          confirm();
          check?.();
          return result;
        });
      }

      async function runLocalWrite<T>(
        operation: () => T,
        { remainingMs, checkDeadline }: LocalWriteWindow,
      ): Promise<T> {
        if (readonly) throw new SupervisionError("STATE");
        try {
          // This is the connection dedicated to this local attempt. Never
          // hand over its deadline to SQLite's synchronous busy handler.
          database.pragma("busy_timeout = 0");
        } catch (error) {
          profileError(error);
        }
        for (;;) {
          const acquisition = { entered: false };
          try {
            checkDeadline?.();
            const transaction = transactionFor(() => {
              acquisition.entered = true;
              checkDeadline?.();
              return operation();
            }, checkDeadline);
            // DELETE mode must exclude readers before checking eligibility.
            // In WAL this has the same locking as BEGIN IMMEDIATE.
            return transaction.exclusive();
          } catch (error) {
            if (
              acquisition.entered ||
              !(error instanceof Database.SqliteError) ||
              !error.code.startsWith("SQLITE_BUSY")
            )
              profileError(error);
            const available = remainingMs();
            if (available <= 0) {
              checkDeadline?.();
              profileError(error);
            }
            await setTimeout(Math.min(25, available));
          }
        }
      }

      return {
        database,
        id: physicalProfileId(before),
        directory,
        run<T>(operation: () => T): T {
          try {
            const transaction = transactionFor(operation);
            return readonly ? transaction.deferred() : transaction.immediate();
          } catch (error) {
            profileError(error);
          }
        },
        runLocalWrite,
        close: () => {
          database.close();
        },
      };
    } catch (error) {
      database.close();
      throw error;
    }
  } catch (error) {
    profileError(error);
  }
}

export function withProfile<T>(
  environment: Environment,
  readonly: boolean,
  run: (database: Database.Database, profileId: string, directory: BigIntStats) => T,
  beforeOpen?: (directory: BigIntStats) => void,
): T | undefined {
  const profile = openChatSupervisionProfile(environment, readonly, beforeOpen);
  if (!profile) return undefined;
  try {
    return profile.run(() => run(profile.database, profile.id, profile.directory));
  } finally {
    profile.close();
  }
}
