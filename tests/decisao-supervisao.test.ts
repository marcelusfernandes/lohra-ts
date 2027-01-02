import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readBoundedFile } from "../src/commands/chat-recovery-file.js";
import { ChatEffects } from "../src/state/chat-effects.js";
import {
  openStateForEnvironment,
  readChatSupervisionDecision as read,
  recordChatSupervisionDecision as record,
  SessionRepository,
  stateDatabasePath,
  type ChatSupervisionChange,
  type ChatSupervisionDecision,
  type ChatSupervisionTarget,
  type StateConnection,
} from "../src/state/index.js";
import type { Request } from "./fixtures/decisao-supervisao/worker.js";

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    lstatSync: vi.fn(original.lstatSync),
    statSync: vi.fn(original.statSync),
  };
});

const lstat = vi.mocked(fs.lstatSync);
const stat = vi.mocked(fs.statSync);
const digest = "a".repeat(64);
const privateRequest = "não publicar o conteúdo deste pedido";
const busy = "CHAT_SESSION_BUSY";
const stale = "CHAT_SUPERVISION_STALE";
const evidence = "CHAT_SUPERVISION_EVIDENCE";
const stateError = "CHAT_SUPERVISION_STATE";
const worker = fileURLToPath(new URL("./fixtures/decisao-supervisao/worker.ts", import.meta.url));

let scratch: string;
let env: Record<string, string>;
let target: ChatSupervisionTarget;
let connection: StateConnection | undefined;
let workers: Map<ChildProcess, Promise<unknown>>;

beforeEach(() => {
  scratch = fs.realpathSync.native(mkdtempSync(join(tmpdir(), "lohra-decisao-")));
  env = { LOHRA_HOME: join(scratch, "home") };
  target = {
    sessionId: "sessao-a",
    taskId: "tarefa-a",
    cwd: join(scratch, "workspace"),
    contractDigest: digest,
  };
  mkdirSync(target.cwd);
  workers = new Map();
});
afterEach(async () => {
  lstat.mockReset();
  stat.mockReset();
  vi.restoreAllMocks();
  for (const [child, closed] of workers) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
  connection?.close();
  connection = undefined;
  rmSync(scratch, { recursive: true, force: true });
});

function enable(
  expectedRevision: string | null = null,
): ChatSupervisionChange & { action: "enable" } {
  return {
    action: "enable",
    expectedRevision,
    limits: { deadlineMs: Date.now() + 60_000, maxRestarts: 2, maxTokens: 1300 },
  };
}

function setup(): Database.Database {
  connection = openStateForEnvironment(env);
  return connection.database;
}

function seed(
  db: Database.Database,
  scope = target,
  options: {
    readonly receipt?: boolean;
    readonly contract?: string | null;
    readonly session?: boolean;
  } = {},
): string {
  if (options.session !== false)
    new SessionRepository(db).createSession({ id: scope.sessionId, cwd: scope.cwd });
  const path = join(scope.cwd, "entrega.txt");
  if (!existsSync(path)) writeFileSync(path, "entrega confirmada");
  const effects = new ChatEffects(db, scope.sessionId);
  effects.claim();
  effects.reserveWrite(scope.taskId, {
    cwd: scope.cwd,
    request: privateRequest,
    contractDigest: options.contract === undefined ? scope.contractDigest : options.contract,
    obligations: ["write_file"],
  });
  if (options.receipt !== false)
    effects.record(scope.taskId, JSON.stringify(readBoundedFile(path).receipt));
  effects.release(false, scope.taskId);
  return path;
}

function revision(decision: ChatSupervisionDecision): string {
  if (!("revision" in decision)) throw new Error("expected decision revision");
  return decision.revision;
}

function start(
  operation: Request["operation"],
  change: ChatSupervisionChange = enable(),
  { barrier, environment = env }: { barrier?: string; environment?: Record<string, string> } = {},
) {
  const child = fork(worker, [], {
    execArgv: ["--import", import.meta.resolve("tsx")],
    silent: true,
  });
  const closed = once(child, "exit");
  workers.set(child, closed);
  const result = new Promise<unknown>((resolve, reject) => {
    child.once("message", resolve);
    child.once("exit", () => {
      reject(new Error("worker exited before reply"));
    });
    child.once("error", reject);
  });
  child.send({ environment, target, operation, change, ...(barrier ? { barrier } : {}) });
  return { child, closed, result };
}

function snapshots(db: Database.Database) {
  return ["chat_effects", "sessions", "messages", "chat_supervision_decisions"].map((table) =>
    db.prepare("SELECT * FROM " + table).all(),
  );
}

function observeDatabaseAt(readNumber: number, identity: "missing" | "different") {
  const path = stateDatabasePath(env);
  const physical = fs.realpathSync.native(path);
  const observe = lstat.getMockImplementation();
  if (!observe) throw new Error("expected original metadata observation");
  let reads = 0;
  lstat.mockImplementation((...args) => {
    const entry = observe(...args);
    if (!entry || (args[0] !== path && args[0] !== physical) || ++reads !== readNumber)
      return entry;
    if (identity === "missing") return undefined;
    return Object.assign(entry, { ino: BigInt(entry.ino) + 1n });
  });
}

describe("decisão durável de supervisão", () => {
  it("lê um perfil ausente sem criar pastas ou banco", () => {
    expect(read(env, target)).toEqual({ status: "absent" });
    expect(existsSync(env.LOHRA_HOME ?? "")).toBe(false);
    expect(() => record(env, target, enable())).toThrow(stateError);
    expect(existsSync(env.LOHRA_HOME ?? "")).toBe(false);
  });

  it("lê o esquema anterior sem migração e preserva recibos, sessões e chat manual", () => {
    const path = stateDatabasePath(env);
    mkdirSync(dirname(path), { recursive: true });
    const legacy = new Database(path);
    legacy.exec(
      "CREATE TABLE chat_effects (session_id TEXT PRIMARY KEY, holder TEXT, pid INTEGER, pending TEXT, receipt TEXT)",
    );
    legacy
      .prepare("INSERT INTO chat_effects VALUES (?,NULL,NULL,?,?)")
      .run(target.sessionId, target.taskId, "anterior");
    legacy.prepare("INSERT INTO chat_effects VALUES ('outra',NULL,NULL,'pendente',NULL)").run();
    legacy.close();
    const before = readFileSync(path);
    expect(read(env, target)).toEqual({ status: "absent" });
    expect(readFileSync(path)).toEqual(before);
    const db = setup();
    const lease = new ChatEffects(db, target.sessionId);
    expect(lease.claim()).toEqual({ pending: target.taskId, receipt: "anterior" });
    lease.release(false, target.taskId);
    expect(() => record(env, target, enable())).toThrow(evidence);
    lease.acknowledge(target.taskId);
    expect(db.prepare("SELECT pending FROM chat_effects WHERE session_id = 'outra'").get()).toEqual(
      { pending: "pendente" },
    );
    const fresh = new ChatEffects(db, "manual");
    fresh.claim();
    fresh.release(true, null);
    expect(read(env, target)).toEqual({ status: "absent" });
  });

  it("vincula a decisão a tarefa, sessão, perfil, raiz física e contrato, sem guardar texto privado", () => {
    const db = setup();
    const file = seed(db);
    const before = snapshots(db);
    const path = stateDatabasePath(env);
    const dbBefore = readFileSync(path);
    const walBefore = readFileSync(path + "-wal");
    expect(read(env, target)).toEqual({ status: "absent" });
    expect(readFileSync(path)).toEqual(dbBefore);
    expect(readFileSync(path + "-wal")).toEqual(walBefore);
    const change = enable();
    const saved = record(env, target, change);
    expect(saved).toMatchObject({ status: "enabled", limits: change.limits });
    expect(read(env, target)).toEqual(saved);
    expect(read(env, { ...target, contractDigest: null })).toEqual({
      status: "blocked",
      revision: revision(saved),
      reason: "evidence",
    });
    const link = join(scratch, "atalho");
    symlinkSync(target.cwd, link);
    expect(read(env, { ...target, cwd: link })).toEqual(saved);
    for (const scope of [
      { ...target, taskId: "outra" },
      { ...target, sessionId: "outra" },
    ])
      expect(read(env, scope)).toEqual({ status: "absent" });
    db.pragma("wal_checkpoint(TRUNCATE)");
    const other = { ...env, LOHRA_PROFILE: "outro" };
    const otherPath = stateDatabasePath(other);
    mkdirSync(dirname(otherPath), { recursive: true });
    copyFileSync(path, otherPath);
    expect(read(other, target)).toEqual({ status: "absent" });
    expect(snapshots(db).slice(0, 3)).toEqual(before.slice(0, 3));
    const output = inspect({
      row: db.prepare("SELECT * FROM chat_supervision_decisions").get(),
      read: read(env, target),
    });
    for (const value of [privateRequest, target.cwd, file, "entrega confirmada"])
      expect(output).not.toContain(value);
  });

  it.each([0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])(
    "recusa prazo e limites inválidos (%s) sem gravar",
    (invalid) => {
      const db = setup();
      seed(db);
      const change = enable();
      for (const key of ["deadlineMs", "maxTokens", "maxRestarts"] as const)
        expect(() =>
          record(env, target, { ...change, limits: { ...change.limits, [key]: invalid } }),
        ).toThrow("CHAT_SUPERVISION_INVALID");
      expect(read(env, target)).toEqual({ status: "absent" });
    },
  );

  it("recusa prazo vencido e sinaliza uma autorização que perdeu o prazo", () => {
    const db = setup();
    seed(db);
    const change = enable();
    expect(() =>
      record(env, target, { ...change, limits: { ...change.limits, deadlineMs: Date.now() } }),
    ).toThrow("CHAT_SUPERVISION_INVALID");
    const saved = record(env, target, change);
    vi.spyOn(Date, "now").mockReturnValue(change.limits.deadlineMs);
    expect(read(env, target)).toEqual({
      status: "blocked",
      revision: revision(saved),
      reason: "expired",
    });
  });

  it("não habilita uma reserva incerta, recibo inválido, contrato trocado ou sessão inexistente", () => {
    const db = setup();
    const path = seed(db, target, { receipt: false });
    const update = db.prepare("UPDATE chat_effects SET receipt = ? WHERE session_id = ?");
    expect(() => record(env, target, enable())).toThrow(evidence);
    update.run('{"status":"confirmado"}', target.sessionId);
    expect(() => record(env, target, enable())).toThrow(evidence);
    const receipt = readBoundedFile(path).receipt;
    update.run(JSON.stringify({ ...receipt, blocked: true }), target.sessionId);
    expect(() => record(env, target, enable())).toThrow(evidence);
    update.run(JSON.stringify(receipt), target.sessionId);
    expect(() => record(env, { ...target, contractDigest: "b".repeat(64) }, enable())).toThrow(
      evidence,
    );
    db.prepare("DELETE FROM sessions WHERE id = ?").run(target.sessionId);
    expect(() => record(env, target, enable())).toThrow(evidence);
    expect(read(env, target)).toEqual({ status: "absent" });
  });

  it("recusa recibo de fora da raiz mesmo quando a entrega é verificável", () => {
    const db = setup();
    seed(db);
    const outside = join(scratch, "fora.txt");
    writeFileSync(outside, "entrega confirmada");
    db.prepare("UPDATE chat_effects SET receipt = ?").run(
      JSON.stringify(readBoundedFile(outside).receipt),
    );
    expect(() => record(env, target, enable())).toThrow(evidence);
    expect(read(env, target)).toEqual({ status: "absent" });
  });

  it("permite revogar um consentimento cuja pendência foi resolvida", () => {
    const db = setup();
    seed(db);
    const saved = record(env, target, enable());
    new ChatEffects(db, target.sessionId).acknowledge(target.taskId);
    expect(read(env, target)).toMatchObject({ status: "blocked", reason: "evidence" });
    const revoked = record(env, target, { action: "revoke", expectedRevision: revision(saved) });
    expect(revoked).toMatchObject({ status: "revoked" });
    expect(read(env, target)).toEqual(revoked);
    expect(db.prepare("SELECT * FROM chat_effects").all()).toEqual([]);
  });

  it("neutraliza a autorização ao trocar o arquivo, intenção ou raiz física", () => {
    const db = setup();
    const path = seed(db);
    const fileBefore = statSync(path, { bigint: true });
    const saved = record(env, target, enable());
    expect(statSync(path, { bigint: true }).mtimeNs).toBe(fileBefore.mtimeNs);
    writeFileSync(path, "entrega divergente");
    const blocked = { status: "blocked", revision: revision(saved), reason: "evidence" };
    expect(read(env, target)).toEqual(blocked);
    const manual = new ChatEffects(db, target.sessionId);
    manual.acknowledge(target.taskId);
    seed(db, target, { session: false });
    expect(read(env, target)).toEqual(blocked);
    renameSync(target.cwd, target.cwd + "-antigo");
    mkdirSync(target.cwd);
    writeFileSync(path, "entrega divergente");
    db.prepare("UPDATE chat_effects SET receipt = ?").run(
      JSON.stringify(readBoundedFile(path).receipt),
    );
    expect(read(env, target)).toEqual(blocked);
    expect(() => record(env, target, enable(revision(saved)))).toThrow(evidence);
  });

  it("mantém pausa, revogação e cancelamento ante leituras antigas e repetição de texto", () => {
    const db = setup();
    seed(db);
    const saved = record(env, target, enable());
    const pause = record(env, target, { action: "pause", expectedRevision: revision(saved) });
    expect(pause).toMatchObject({ status: "paused" });
    expect(() => record(env, target, enable())).toThrow(stale);
    expect(() => record(env, target, enable(revision(saved)))).toThrow(stale);
    expect(() =>
      record(env, target, { action: "revoke", expectedRevision: revision(saved) }),
    ).toThrow(stale);
    expect(read(env, target)).toEqual(pause);
    const revoke = record(env, target, { action: "revoke", expectedRevision: revision(pause) });
    expect(revoke).toMatchObject({ status: "revoked" });
    const manual = new ChatEffects(db, target.sessionId);
    manual.claim("new");
    manual.release(false, target.taskId);
    expect(read(env, target)).toEqual(revoke);
    const cancel = record(env, target, { action: "cancel", expectedRevision: revision(revoke) });
    expect(cancel).toMatchObject({ status: "cancelled" });
    expect(() => record(env, target, enable(revision(cancel)))).toThrow(
      "CHAT_SUPERVISION_CANCELLED",
    );
    expect(read(env, target)).toEqual(cancel);
  });

  it("aceita pausa preventiva de uma pendência e nova habilitação só por revisão explícita", () => {
    seed(setup());
    const pause = record(env, target, { action: "pause", expectedRevision: null });
    expect(() => record(env, target, enable())).toThrow(stale);
    expect(record(env, target, enable(revision(pause)))).toMatchObject({ status: "enabled" });
  });

  it("perde a disputa ao dono vivo, mantém pausa após SIGKILL e deixa outro processo revogar", async () => {
    seed(setup());
    const saved = record(env, target, enable());
    const pause = record(env, target, { action: "pause", expectedRevision: revision(saved) });
    const owner = start("hold");
    expect(await owner.result).toEqual({ held: true, pending: target.taskId });
    const action = { action: "revoke", expectedRevision: revision(pause) } as const;
    expect(await start("write", action).result).toEqual({ error: busy });
    expect(await start("read").result).toEqual({ decision: pause });
    owner.child.kill("SIGKILL");
    await owner.closed;
    const next = await start("write", action).result;
    expect(next).toMatchObject({ decision: { status: "revoked" } });
    expect(await start("read").result).toEqual(next);
  }, 15_000);

  it.each(["pasta direta", "caixa alternativa"])(
    "compartilha revisão, posse e cancelamento quando dois processos abrem o mesmo banco por %s",
    async (alias) => {
      env.LOHRA_PROFILE = "Ops";
      const db = setup();
      seed(db);
      const path = stateDatabasePath(env);
      const alternate =
        alias === "pasta direta" ? { LOHRA_HOME: dirname(path) } : { ...env, LOHRA_PROFILE: "ops" };
      const alternatePath = stateDatabasePath(alternate);
      // Reproduce a native case alias on case-insensitive volumes. On other
      // volumes a directory symlink gives the same physical database.
      if (!existsSync(alternatePath)) symlinkSync(dirname(path), dirname(alternatePath), "dir");
      const physical = statSync(path, { bigint: true });
      const second = statSync(alternatePath, { bigint: true });
      expect([second.dev, second.ino]).toEqual([physical.dev, physical.ino]);

      const saved = record(env, target, enable());
      const viaAlias = { environment: alternate };
      const cancel = { action: "cancel", expectedRevision: revision(saved) } as const;
      const observed = await start("read", undefined, viaAlias).result;
      const outdated = await start("write", { ...cancel, expectedRevision: null }, viaAlias).result;
      expect({ observed, outdated }).toEqual({
        observed: { decision: saved },
        outdated: { error: stale },
      });

      const holder = start("hold");
      expect(await holder.result).toEqual({ held: true, pending: target.taskId });
      expect(await start("write", cancel, viaAlias).result).toEqual({ error: busy });
      holder.child.kill("SIGKILL");
      await holder.closed;

      const changed = await start("write", cancel, viaAlias).result;
      const cancelled = read(alternate, target);
      expect(cancelled.status).toBe("cancelled");
      expect(changed).toEqual({ decision: cancelled });
      expect(await start("read").result).toEqual({ decision: cancelled });
      expect(await start("write", enable(revision(cancelled))).result).toEqual({
        error: "CHAT_SUPERVISION_CANCELLED",
      });
      expect(db.prepare("SELECT count(*) FROM chat_supervision_decisions").pluck().get()).toBe(1n);
    },
    15_000,
  );

  it("reabre a mesma decisão a partir de um banco sem WAL ou SHM preexistente", () => {
    const db = setup();
    seed(db);
    const pending = record(env, target, enable());
    const path = stateDatabasePath(env);
    expect(existsSync(path + "-wal")).toBe(true);
    expect(read(env, target)).toEqual(pending);

    connection?.close();
    connection = undefined;
    expect(existsSync(path + "-wal")).toBe(false);
    expect(existsSync(path + "-shm")).toBe(false);
    expect(read(env, target)).toEqual(pending);

    const paused = record(env, target, { action: "pause", expectedRevision: revision(pending) });
    expect(paused.status).toBe("paused");
    expect(read(env, target)).toEqual(paused);
  });

  it.each(["missing", "different"] as const)(
    "recusa consulta e gravação quando a observação do banco na abertura é %s",
    (identity) => {
      const db = setup();
      seed(db);
      const saved = record(env, target, enable());
      const before = snapshots(db);
      const pause = { action: "pause", expectedRevision: revision(saved) } as const;

      observeDatabaseAt(3, identity);
      expect(() => read(env, target)).toThrow(stateError);
      lstat.mockReset();
      observeDatabaseAt(3, identity);
      expect(() => record(env, target, pause)).toThrow(stateError);
      expect(snapshots(db)).toEqual(before);
      lstat.mockReset();

      expect(read(env, target)).toEqual(saved);
      const lease = new ChatEffects(db, target.sessionId);
      expect(lease.claim()).toMatchObject({ pending: target.taskId });
      lease.release(false, target.taskId);
      expect(record(env, target, pause).status).toBe("paused");
    },
  );

  it("recusa habilitação quando muda a observação do diretório durante a abertura", () => {
    const db = setup();
    seed(db);
    const before = snapshots(db);
    const parent = dirname(fs.realpathSync.native(stateDatabasePath(env)));
    const observe = stat.getMockImplementation();
    if (!observe) throw new Error("expected original metadata observation");
    let reads = 0;
    stat.mockImplementation((...args) => {
      const entry = observe(...args);
      if (!entry || !("ctimeNs" in entry) || args[0] !== parent || ++reads !== 2) return entry;
      return Object.assign(entry, { ctimeNs: entry.ctimeNs + 1n });
    });

    expect(() => record(env, target, enable())).toThrow(stateError);
    expect(snapshots(db)).toEqual(before);
  });

  it("desfaz a decisão e a posse se perder a confirmação física antes do commit", () => {
    const db = setup();
    seed(db);
    const before = snapshots(db);
    observeDatabaseAt(4, "different");
    expect(() => record(env, target, enable())).toThrow(stateError);
    expect(snapshots(db)).toEqual(before);
    lstat.mockReset();
    expect(read(env, target)).toEqual({ status: "absent" });
  });

  it("não transfere a habilitação a uma cópia que substitui o banco na mesma pasta", () => {
    const db = setup();
    seed(db);
    const path = stateDatabasePath(env);
    const saved = record(env, target, enable());
    const oldPath = path + "-original";
    db.pragma("wal_checkpoint(TRUNCATE)");
    connection?.close();
    connection = undefined;
    renameSync(path, oldPath);
    copyFileSync(oldPath, path);
    expect(statSync(path, { bigint: true }).ino).not.toBe(statSync(oldPath, { bigint: true }).ino);
    expect(read(env, target)).toEqual({ status: "absent" });
    rmSync(path);
    renameSync(oldPath, path);
    expect(read(env, target)).toEqual(saved);
  });

  it("mantém a decisão vinculada à pasta física ao mover o mesmo arquivo", () => {
    const db = setup();
    seed(db);
    const path = stateDatabasePath(env);
    const saved = record(env, target, enable());
    const other = { LOHRA_HOME: join(scratch, "outro-home") };
    const moved = stateDatabasePath(other);
    mkdirSync(dirname(moved));
    db.pragma("wal_checkpoint(TRUNCATE)");
    connection?.close();
    connection = undefined;
    const before = statSync(path, { bigint: true });
    renameSync(path, moved);
    const after = statSync(moved, { bigint: true });
    expect([after.dev, after.ino]).toEqual([before.dev, before.ino]);
    expect(read(other, target)).toEqual({ status: "absent" });
    renameSync(moved, path);
    expect(read(env, target)).toEqual(saved);
  });

  it("dois processos a partir da mesma revisão fazem apenas uma mudança", async () => {
    seed(setup());
    const saved = record(env, target, enable());
    const actions = [
      { action: "pause", expectedRevision: revision(saved) },
      { action: "revoke", expectedRevision: revision(saved) },
    ] as const;
    const results = await Promise.all(actions.map((action) => start("write", action).result));
    expect(results).toContainEqual({ error: stale });
    expect(results).toContainEqual({ decision: read(env, target) });
    expect(["paused", "revoked"]).toContain(read(env, target).status);
    expect(await start("read").result).toEqual({ decision: read(env, target) });
  }, 15_000);

  it("mantém leitura e estado original após SIGKILL antes do commit", async () => {
    const db = setup();
    const file = seed(db);
    const saved = record(env, target, enable());
    const before = snapshots(db);
    const stat = statSync(file, { bigint: true });
    const barrier = join(scratch, "escritor-pronto");
    const contender = start(
      "write",
      { action: "pause", expectedRevision: revision(saved) },
      { barrier },
    );
    void contender.result.catch(() => {});
    await vi.waitFor(
      () => {
        expect(existsSync(barrier)).toBe(true);
      },
      { timeout: 5000 },
    );
    expect(readFileSync(barrier, "utf8")).toBe("paused");
    expect(await start("read").result).toEqual({ decision: saved });
    contender.child.kill("SIGKILL");
    await contender.closed;
    expect(await start("read").result).toEqual({ decision: saved });
    expect(snapshots(db)).toEqual(before);
    expect(statSync(file, { bigint: true })).toMatchObject({
      ino: stat.ino,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
    });
  }, 15_000);

  it("desfaz a posse, a decisão e mudanças da transação se a gravação falhar", () => {
    const db = setup();
    seed(db);
    const saved = record(env, target, enable());
    const before = snapshots(db);
    for (const sql of [
      "UPDATE chat_effects SET receipt = NULL; SELECT RAISE(FAIL, 'texto privado');",
      "SELECT RAISE(IGNORE);",
      "UPDATE chat_effects SET holder = 'incorreto' WHERE session_id = new.session_id;",
    ]) {
      db.exec(
        "CREATE TRIGGER failure BEFORE UPDATE ON chat_supervision_decisions BEGIN " + sql + " END",
      );
      expect(() =>
        record(env, target, { action: "pause", expectedRevision: revision(saved) }),
      ).toThrow(stateError);
      expect(snapshots(db)).toEqual(before);
      db.exec("DROP TRIGGER failure");
    }
    connection?.close();
    connection = undefined;
    writeFileSync(stateDatabasePath(env), "estado inválido");
    expect(() => read(env, target)).toThrow(stateError);
    expect(() => record(env, target, enable())).toThrow(stateError);
  });
});
