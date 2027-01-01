import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type BigIntStats,
} from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";

import { profileBaseHome, resolvePaths } from "../config/paths.js";
import { readActivity } from "../state/activity.js";
import { walCoverage, walHeader } from "./read-wal.js";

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

function unchanged(a: BigIntStats, b: BigIntStats) {
  return sameFile(a, b) && a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
}

function stable(a: Location, b: Location | null, opening = false) {
  if (
    !b ||
    a.path !== b.path ||
    !sameFile(a.file, b.file) ||
    !sameFile(a.wal, b.wal) ||
    !sameFile(a.shm, b.shm)
  )
    return false;
  // Um checkpoint durante a transação WAL pode avançar o arquivo principal.
  return (!opening && !!a.wal && b.file.size >= a.file.size) || unchanged(a.file, b.file);
}

// Um close() feito por fs ou por outra cópia do SQLite cancela os locks
// POSIX do processo inteiro no arquivo. O próprio Node lê o cabeçalho num
// processo separado, sem shell, sem o ambiente do host e sem caminho em argv.
const HEADER_PROBE = `
  const fs = require("node:fs");
  const [path, dev, ino] = JSON.parse(fs.readFileSync(0, "utf8"));
  let fd;
  try {
    fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const file = fs.fstatSync(fd, { bigint: true });
    if (!file.isFile() || String(file.dev) !== dev || String(file.ino) !== ino) {
      process.exitCode = 2;
    } else {
      const header = Buffer.alloc(100);
      const count = fs.readSync(fd, header, 0, header.length, 0);
      process.stdout.write(header.subarray(0, count));
    }
  } catch (error) {
    process.exitCode = error.code === "ENOENT" ? 2 :
      ["EPERM", "EACCES", "ELOOP"].includes(error.code) ? 3 : 4;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
`;

interface FileHeader {
  readonly file: BigIntStats;
  readonly walMode: boolean;
  readonly pageSize: number;
  readonly pages: number;
  readonly physical: number;
  readonly bytes: Buffer;
}
let lastHeader: FileHeader | undefined;
let coverage: { header: FileHeader; wal: BigIntStats; generation: Buffer } | undefined;

function readHeader({ path, file }: Location) {
  // Sem páginas, até um leitor SQLite pode apagar um WAL existente.
  if (file.size < 512n || file.size % 512n !== 0n) throw new ActivityReadError("format");
  if (lastHeader && unchanged(lastHeader.file, file)) return lastHeader;
  const result = spawnSync(process.execPath, ["--input-type=commonjs", "--eval", HEADER_PROBE], {
    cwd: "/",
    env: { NODE_V8_COVERAGE: undefined },
    timeout: 2_000,
    killSignal: "SIGKILL",
    maxBuffer: 512,
    input: JSON.stringify([path, String(file.dev), String(file.ino)]),
  });
  if (result.status === 2) throw new ActivityReadError("busy");
  if (result.status === 3) throw new ActivityReadError("access");
  if (result.error || result.status !== 0) throw new ActivityReadError("storage");
  const header = result.stdout;
  if (header.length !== 100 || !header.subarray(0, 16).equals(Buffer.from("SQLite format 3\0")))
    throw new ActivityReadError("format");
  const size = header.readUInt16BE(16);
  const pageSize = size === 1 ? 65536 : size;
  const version = header[18];
  // O número de páginas (28) só vale se o contador de alterações (24)
  // coincidir com a versão que o validou (92). Uma página inteira ainda
  // pode ser apenas o começo de um arquivo truncado.
  const pages = header.readUInt32BE(24) === header.readUInt32BE(92) ? header.readUInt32BE(28) : 0;
  if (
    pageSize < 512 ||
    (pageSize & (pageSize - 1)) !== 0 ||
    file.size % BigInt(pageSize) !== 0n ||
    pageSize - header.readUInt8(20) < 480 ||
    (version !== 1 && version !== 2) ||
    version !== header[19] ||
    header[21] !== 64 ||
    header[22] !== 32 ||
    header[23] !== 32
  )
    throw new ActivityReadError("format");
  const physical = Number(file.size / BigInt(pageSize));
  lastHeader = { file, walMode: version === 2, pageSize, pages, physical, bytes: header };
  return lastHeader;
}

// No VFS Unix, o SQLite guarda os locks no banco e na região compartilhada,
// não no arquivo de frames. Cada inspeção usa um descritor de leitura novo.
function walGeneration(
  { path, wal }: Location,
  inspectHeader?: (fd: number, opened: BigIntStats, bytes: Buffer) => void,
) {
  if (!wal || wal.size === 0n) return undefined;
  if (wal.size < 32n) throw new ActivityReadError("busy");
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(path + "-wal", flags);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!sameFile(wal, opened)) throw new ActivityReadError("busy");
    const readBytes = () => {
      const bytes = Buffer.alloc(32);
      if (readSync(fd, bytes, 0, bytes.length, 0) !== 32 || bytes.every((byte) => byte === 0))
        throw new ActivityReadError("busy");
      return bytes;
    };
    const bytes = readBytes();
    if (inspectHeader) {
      inspectHeader(fd, opened, bytes);
      // Antes do driver, admita novos frames, mas não uma nova geração.
      const current = fstatSync(fd, { bigint: true });
      if (current.size < opened.size || (!unchanged(opened, current) && !bytes.equals(readBytes())))
        throw new ActivityReadError("busy");
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function checkWal(location: Location, header: FileHeader) {
  const { wal, shm } = location;
  const short = header.physical < header.pages;
  if (short && (!wal || wal.size < 32n)) throw new ActivityReadError("format");
  if (!wal) return undefined;
  if (!header.walMode) throw new ActivityReadError("format");
  if (!shm || shm.size < 32768n) throw new ActivityReadError("busy");
  return walGeneration(location, (fd, opened, bytes) => {
    const sum = walHeader(bytes, header.pageSize);
    if (!sum) {
      // Uma única releitura distingue corrupção estável de troca de geração.
      if (
        !unchanged(wal, opened) ||
        !walGeneration(location)?.equals(bytes) ||
        !unchanged(opened, fstatSync(fd, { bigint: true }))
      )
        throw new ActivityReadError("busy");
      throw new ActivityReadError("format");
    }
    if (!short) return;
    // Crescer não prova que o prefixo anterior permaneceu intacto.
    if (
      coverage?.header === header &&
      unchanged(coverage.wal, opened) &&
      coverage.generation.equals(bytes)
    )
      return;
    const result = walCoverage(fd, opened.size, bytes, header, sum);
    const current = fstatSync(fd, { bigint: true });
    if (!unchanged(opened, current)) {
      // O produtor pode anexar novos commits durante a verificação.
      // Nesse caso, o prefixo já lido vale só para esta abertura.
      if (result !== "covered" || current.size <= opened.size) throw new ActivityReadError("busy");
      return;
    }
    if (result !== "covered") throw new ActivityReadError(result);
    coverage = { header, wal: opened, generation: bytes };
  });
}

function open({ path, wal }: Location, walMode: boolean) {
  // Em DELETE o driver do escritor preserva os locks de outras conexões.
  if (wal || !walMode)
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
  const header = readHeader(location);
  const instant = now();
  const checkOpening = () => {
    const current = locate(scope);
    if (!current || !stable(location, current, true)) throw new ActivityReadError("busy");
    return current;
  };
  const before = checkWal(checkOpening(), header);
  if (header.physical < header.pages) checkOpening();
  const db = open(location, header.walMode);
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
    const { generation, ...page } = readActivity(db, {
      after,
      now: () => {
        checkOpening();
        return instant;
      },
      limit,
      ...(session === undefined ? {} : { session }),
    });
    const current = locate(scope);
    if (!current || !stable(location, current)) throw new ActivityReadError("busy");
    const afterWal = walGeneration(current);
    if (before ? !afterWal?.equals(before) : afterWal) throw new ActivityReadError("busy");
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

function classify(error: unknown): Failure {
  if (typeof error !== "object" || error === null || !("code" in error)) return "format";
  const { code } = error;
  if (code === "ERR_SQLITE_ERROR" && "errcode" in error && typeof error.errcode === "number") {
    // O byte baixo é o código primário, inclusive nos erros estendidos.
    const primary = error.errcode & 0xff;
    if ([5, 6, 15].includes(primary)) return "busy";
    if ([3, 8, 14, 23].includes(primary)) return "access";
    if ([7, 10, 13].includes(primary)) return "storage";
  }
  if (typeof code !== "string") return "format";
  if (
    ["EACCES", "EPERM", "ELOOP", "ENOTDIR"].includes(code) ||
    /^SQLITE_(PERM|READONLY|CANTOPEN|AUTH)(_|$)/u.test(code)
  )
    return "access";
  if (
    ["EBUSY", "EAGAIN", "ENOENT"].includes(code) ||
    /^SQLITE_(BUSY|LOCKED|PROTOCOL)(_|$)/u.test(code)
  )
    return "busy";
  if (
    ["EIO", "ENOMEM", "EMFILE", "ENFILE", "ENOSPC"].includes(code) ||
    /^SQLITE_(IOERR|FULL|NOMEM)(_|$)/u.test(code)
  )
    return "storage";
  return "format";
}

/** Um passo do monitor. Só a ausência do arquivo devolve null. */
export function readProfileActivity(options: ActivityReadOptions): ActivityPage | null {
  try {
    return read(options);
  } catch (error) {
    if (error instanceof ActivityReadError) throw error;
    throw new ActivityReadError(classify(error));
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
