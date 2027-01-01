import { createHmac } from "node:crypto";
import { lstatSync, realpathSync, type BigIntStats } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";

import { profileBaseHome, resolvePaths } from "../config/paths.js";
import { readActivity } from "../state/activity.js";

export interface ActivityReadOptions {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly session?: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly now?: () => number;
}
export type ActivityPage = Omit<ReturnType<typeof readActivity>, "generation"> & {
  readonly cursor: string;
};
type Failure =
  | "profile"
  | "session"
  | "cursor"
  | "query"
  | "access"
  | "busy"
  | "format"
  | "unsupported"
  | "storage";
export class ActivityReadError extends Error {
  public constructor(public readonly reason: Failure) {
    super("activity: " + reason);
  }
}

function target(environment: ActivityReadOptions["environment"]) {
  try {
    const { base, home, profile } = resolvePaths(environment);
    if (!isAbsolute(base) || base.split(sep).includes("..") || profileBaseHome(resolve(base)))
      throw new ActivityReadError("profile");
    return { base: resolve(base), home: resolve(home), profile };
  } catch {
    // validateProfileName inclui o valor fornecido. Nunca o apresentar no terminal.
    throw new ActivityReadError("profile");
  }
}

function inspect(path: string, directory = false) {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!entry) return undefined;
  const allowed = directory
    ? entry.isDirectory() && (entry.mode & 0o100n) !== 0n
    : entry.isFile() && entry.nlink === 1n && (entry.mode & 0o400n) !== 0n;
  if (!allowed || Number(entry.uid) !== process.getuid?.() || (entry.mode & 0o002n) !== 0n)
    throw new ActivityReadError("access");
  return entry;
}

function locate(scope: ReturnType<typeof target>) {
  const { base, home, profile } = scope;
  if (!inspect(base, true)) return null;
  if (profile !== null && (!inspect(dirname(home), true) || !inspect(home, true))) return null;
  const path = join(home, "state.db");
  const file = inspect(path);
  if (!file) return null;
  const canonical = realpathSync.native(path);
  const root = realpathSync.native(base);
  const expected =
    profile === null ? join(root, "state.db") : join(root, "profiles", profile, "state.db");
  if (canonical !== expected) throw new ActivityReadError("access");
  const wal = inspect(canonical + "-wal");
  const shm = inspect(canonical + "-shm");
  if (inspect(canonical + "-journal") || Boolean(wal) !== Boolean(shm))
    throw new ActivityReadError("busy");
  return { path: canonical, file, wal, shm };
}

type Location = NonNullable<ReturnType<typeof locate>>;
function sameFile(a: BigIntStats | undefined, b: BigIntStats | undefined) {
  return a?.dev === b?.dev && a?.ino === b?.ino;
}

function stable(a: Location, b: Location | null) {
  if (
    !b ||
    a.path !== b.path ||
    !sameFile(a.file, b.file) ||
    !sameFile(a.wal, b.wal) ||
    !sameFile(a.shm, b.shm)
  )
    return false;
  // Sem WAL não há lock na abertura imutável. Uma escrita invalida a captura.
  return (
    !!a.wal ||
    (a.file.ctimeNs === b.file.ctimeNs &&
      a.file.mtimeNs === b.file.mtimeNs &&
      a.file.size === b.file.size)
  );
}

function open({ path, wal }: Location) {
  if (wal)
    return new Database(path, {
      readonly: true,
      fileMustExist: true,
      timeout: 50,
    }).defaultSafeIntegers(true);
  // O SQLite pode criar -wal e -shm até com readonly. Sem auxiliares,
  // carregar apenas aqui o módulo nativo com suporte a SQLITE_OPEN_URI.
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  if (
    !isBuiltin("node:sqlite") ||
    major < 22 ||
    (major === 22 && minor < 15) ||
    (major === 23 && minor < 11)
  )
    throw new ActivityReadError("unsupported");
  const sqlite = process.getBuiltinModule("node:sqlite");
  return new sqlite.DatabaseSync(pathToFileURL(path).href + "?mode=ro&immutable=1", {
    readOnly: true,
  });
}

function position(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  if (
    typeof cursor !== "string" ||
    cursor.length > 60 ||
    !/^(0|[1-9][0-9]{0,15})\.[a-zA-Z0-9_-]{43}$/u.test(cursor)
  )
    throw new ActivityReadError("cursor");
  const n = Number(cursor.split(".")[0]);
  if (!Number.isSafeInteger(n)) throw new ActivityReadError("cursor");
  return n;
}

const SESSION = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

function read({
  environment,
  cursor,
  session,
  limit = 128,
  now = Date.now,
}: ActivityReadOptions): ActivityPage | null {
  if (session !== undefined && (typeof session !== "string" || !SESSION.test(session)))
    throw new ActivityReadError("session");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 512)
    throw new ActivityReadError("query");
  const after = position(cursor);
  const scope = target(environment);
  const location = locate(scope);
  if (!location) return null;
  const db = open(location);
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
    const { generation, ...page } = readActivity(db, {
      after,
      now,
      limit,
      ...(session === undefined ? {} : { session }),
    });
    if (!stable(location, locate(scope))) throw new ActivityReadError("busy");
    // A geração identifica o registro. Não é credencial de acesso ao perfil.
    const token = (n: number) =>
      String(n) +
      "." +
      createHmac("sha256", generation)
        .update(JSON.stringify([location.path, session, n]))
        .digest("base64url");
    if (cursor !== undefined && (cursor !== token(after) || after > page.position))
      throw new ActivityReadError("cursor");
    return { ...page, cursor: token(page.next) };
  } finally {
    db.close();
  }
}

/** Um passo do monitor. Só a ausência do arquivo devolve null. */
export function readProfileActivity(options: ActivityReadOptions): ActivityPage | null {
  try {
    return read(options);
  } catch (error) {
    if (error instanceof ActivityReadError) throw error;
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "EACCES" || code === "EPERM" || code === "SQLITE_CANTOPEN" || code === "ELOOP")
      throw new ActivityReadError("access");
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || code === "ENOENT")
      throw new ActivityReadError("busy");
    if (code === "EIO" || code === "SQLITE_IOERR") throw new ActivityReadError("storage");
    throw new ActivityReadError("format");
  }
}

export async function* followProfileActivity(
  options: ActivityReadOptions & { readonly signal: AbortSignal; readonly intervalMs?: number },
): AsyncGenerator<ActivityPage | null, void> {
  const { signal, intervalMs = 250, ...initial } = options;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 50 || intervalMs > 60_000)
    throw new ActivityReadError("query");
  const { HOME, LOHRA_HOME, LOHRA_PROFILE } = initial.environment;
  const fixed = { ...initial, environment: { HOME, LOHRA_HOME, LOHRA_PROFILE } };
  let cursor = initial.cursor;
  while (!signal.aborted) {
    const page = readProfileActivity(cursor === undefined ? fixed : { ...fixed, cursor });
    if (page) cursor = page.cursor;
    yield page;
    try {
      await delay(intervalMs, undefined, { signal });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return;
      throw error;
    }
  }
}
