import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openStateDatabase, stateDatabasePath } from "../src/state/connection.js";
import { ActivityId, projectActivity } from "../src/watch/activity.js";
import {
  ActivityReadError,
  followProfileActivity,
  readProfileActivity,
  type ActivityReadOptions,
  type ActivityPage,
} from "../src/watch/reader.js";
import { ActivityStore, type ActivityStoreOptions } from "../src/watch/store.js";

const privateText = "PRIVADO_1320";
let root: string;
let environment: { LOHRA_HOME: string; LOHRA_PROFILE: string };
let dir: string;
let path: string;
let time: number;
const now = () => time;
const connections: Database.Database[] = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), privateText));
  environment = { LOHRA_HOME: root, LOHRA_PROFILE: "azul" };
  dir = join(root, "profiles", "azul");
  path = stateDatabasePath(environment);
  time = 1_000;
});
afterEach(() => {
  for (const db of connections.splice(0)) if (db.open) db.close();
  rmSync(root, { recursive: true, force: true });
});

function fixture(options: Partial<ActivityStoreOptions> = {}) {
  const { database: db } = openStateDatabase(path, {
    environment: { LOHRA_SQLITE_BUSY_TIMEOUT_MS: "0" },
  });
  connections.push(db);
  const context = {
    profile: new ActivityId("profile"),
    origin: new ActivityId("origin"),
    session: new ActivityId("session"),
    turn: new ActivityId("turn"),
    task: new ActivityId("task"),
    agent: new ActivityId("agent"),
    attemptId: new ActivityId("attempt"),
    call: new ActivityId("call"),
    relation: "root",
    subject: "tool",
    tool: "mcp",
    phase: "started",
    occurredAtMs: 990,
    parameters: privateText,
  };
  const store = new ActivityStore(db, {
    profile: context.profile,
    now,
    leaseMs: 100,
    history: { maxItems: 5, maxAgeMs: 50 },
    state: { maxItems: 8, maxAgeMs: 500 },
    ...options,
  });
  const event = (seq: number, changes: object = {}) =>
    projectActivity({ ...context, seq, ...changes });
  return { db, store, event, session: String(event(0).session) };
}

function page(options: Partial<ActivityReadOptions> = {}) {
  const value = readProfileActivity({ environment, now, ...options });
  if (value === null) throw new Error("base ausente");
  expect(JSON.stringify(value)).not.toContain(privateText);
  return value;
}
function rejected(reason: string, options: Partial<ActivityReadOptions> = {}) {
  try {
    readProfileActivity({ environment, now, ...options });
  } catch (error) {
    expect(error).toBeInstanceOf(ActivityReadError);
    expect(error).toMatchObject({ reason, message: "activity: " + reason });
    expect(String(error) + JSON.stringify(error)).not.toContain(privateText);
    return;
  }
  throw new Error("leitura aceita");
}

function contents(dir: string) {
  return readdirSync(dir).map((name) => {
    const file = join(dir, name);
    return {
      name,
      digest: createHash("sha256").update(readFileSync(file)).digest("hex"),
      modified: statSync(file, { bigint: true }).mtimeNs,
    };
  });
}

describe("leitura de perfil (#1320)", () => {
  it("aguarda sem criar o perfil, observa a chegada e interrompe a espera sem reabrir", async () => {
    const controller = new AbortController();
    const follow = followProfileActivity({
      environment,
      signal: controller.signal,
      now,
      intervalMs: 50,
    });
    expect(await follow.next()).toEqual({ value: null, done: false });
    expect(readdirSync(root)).toEqual([]);
    const { store, event } = fixture();
    store.append([event(0)]);
    expect(await follow.next()).toMatchObject({ value: { position: 1 }, done: false });
    store.append([event(1, { phase: "completed" })]);
    expect(await follow.next()).toMatchObject({ value: { events: [{ seq: 1 }] } });
    const pending = follow.next();
    controller.abort();
    expect(await pending).toMatchObject({ done: true });
    store.close();
  });

  it("recusa opções sem iniciar polling ou validar pela coerção de tipos", async () => {
    for (const limit of [0, 1.5, 513]) rejected("query", { limit });
    for (const session of ["", privateText, null as unknown as string])
      rejected("session", { session });
    for (const intervalMs of [0, 49, NaN, 60_001]) {
      const stream = followProfileActivity({
        environment,
        intervalMs,
        signal: new AbortController().signal,
      });
      await expect(stream.next()).rejects.toMatchObject({ reason: "query" });
    }
    expect(readdirSync(root)).toEqual([]);
  });

  it("preserva os bytes de arquivos inválidos e de WAL fechado, inclusive nas versões incompatíveis", () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, privateText);
    const invalid = contents(dir);
    rejected("format");
    expect(contents(dir)).toEqual(invalid);
    unlinkSync(path);
    const old = new Database(path);
    old.pragma("journal_mode = WAL");
    old.exec("CREATE TABLE older (v TEXT)");
    old.close();
    const previous = contents(dir);
    rejected("format");
    expect(contents(dir)).toEqual(previous);
    const { db, store, event } = fixture();
    store.append([event(0)]);
    store.close();
    db.close();
    const clean = contents(dir);
    expect(page()).toMatchObject({ position: 1, state: [{ status: "no_signal" }] });
    expect(contents(dir)).toEqual(clean);
    const future = new Database(path);
    future.exec("UPDATE state_meta SET value='100' WHERE key='schema_version'");
    future.close();
    const unsupported = contents(dir);
    rejected("format");
    expect(contents(dir)).toEqual(unsupported);
  });

  it.each([0, 1, 80, 100, 511, 512, 4096])(
    "preserva o WAL e a memória compartilhada com arquivo inválido de %i bytes",
    (size) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path, Buffer.alloc(size));
      writeFileSync(path + "-wal", privateText);
      writeFileSync(path + "-shm", Buffer.alloc(32768));
      const initial = contents(dir);
      rejected("format");
      expect(contents(dir)).toEqual(initial);
    },
  );

  it.each([512, 4096])(
    "recusa arquivo truncado em %i bytes mesmo com a assinatura do SQLite",
    (size) => {
      const { db } = fixture();
      db.close();
      const header = readFileSync(path).subarray(0, size);
      header.writeUInt16BE(4096, 16);
      writeFileSync(path, header);
      writeFileSync(path + "-wal", privateText);
      writeFileSync(path + "-shm", Buffer.alloc(32768));
      const initial = contents(dir);
      rejected("format");
      expect(contents(dir)).toEqual(initial);
    },
  );

  it("valida o tamanho mínimo da página e o código especial para 64 KiB", () => {
    mkdirSync(dir, { recursive: true });
    const initial = new Database(path);
    initial.pragma("page_size=65536");
    initial.exec("VACUUM");
    initial.close();
    const { db } = fixture();
    db.close();
    const header = readFileSync(path);
    expect(header.readUInt16BE(16)).toBe(1);
    expect(page().position).toBe(0);
    writeFileSync(path + "-wal", privateText);
    writeFileSync(path + "-shm", Buffer.alloc(32768));
    for (const size of [0, 2, 4, 8, 16, 32, 64, 128, 256, 768]) {
      header.writeUInt16BE(size, 16);
      writeFileSync(path, header);
      const initial = contents(dir);
      rejected("format");
      expect(contents(dir)).toEqual(initial);
    }
  });

  it("recusa WAL alheio e distingue cabeçalho provisório mesmo com base principal válida", () => {
    const { db } = fixture();
    db.close();
    expect(page().position).toBe(0);
    const validMagic = Buffer.alloc(32);
    validMagic.writeUInt32BE(0x377f0682);
    validMagic.writeUInt32BE(3007000, 4);
    validMagic.writeUInt32BE(16, 8);
    for (const [bytes, reason] of [
      [Buffer.from(privateText), "busy"],
      [Buffer.alloc(32), "busy"],
      [Buffer.alloc(4096, 65), "format"],
      [validMagic, "format"],
    ] as const) {
      writeFileSync(path + "-wal", bytes);
      writeFileSync(path + "-shm", Buffer.alloc(32768));
      const before = contents(dir);
      rejected(reason);
      expect(contents(dir)).toEqual(before);
    }
  });

  it("mantém a posição ao truncar e reiniciar o WAL durante o acompanhamento", () => {
    const { db, store, event } = fixture();
    store.append([event(0)]);
    let cursor = page().cursor;
    for (const [seq, mode] of [
      [1, "TRUNCATE"],
      [2, "RESTART"],
    ] as const) {
      db.pragma("wal_checkpoint(" + mode + ")");
      expect(page({ cursor })).toMatchObject({ position: seq, events: [] });
      store.append([event(seq, { phase: seq === 1 ? "waiting" : "completed" })]);
      const current = page({ cursor });
      expect(current).toMatchObject({ position: seq + 1, gap: false, events: [{ seq }] });
      cursor = current.cursor;
    }
    store.close();
  });

  it("retoma com cursor no checkpoint parcial, inclusive após a saída do leitor antigo", async () => {
    const { db, store, event } = fixture();
    store.append([event(0)]);
    db.pragma("wal_autocheckpoint=0");
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.exec("INSERT INTO state_meta(key,value) VALUES('probe','1'||hex(zeroblob(65536)))");
    const slow = new Database(path, { readonly: true });
    connections.push(slow);
    slow.exec("BEGIN");
    slow.prepare("SELECT value FROM state_meta WHERE key='probe'").get();
    db.exec("UPDATE state_meta SET value='2'||hex(randomblob(65536)) WHERE key='probe'");
    const { cursor } = page();
    const [ck] = db.pragma("wal_checkpoint(PASSIVE)") as { log: bigint; checkpointed: bigint }[];
    expect(Number(ck?.checkpointed)).toBeGreaterThan(0);
    expect(Number(ck?.checkpointed)).toBeLessThan(Number(ck?.log));
    const pages = Number(db.pragma("page_count", { simple: true }));
    const size = Number(db.pragma("page_size", { simple: true }));
    expect(statSync(path).size).toBeLessThan(pages * size);
    expect(db.pragma("quick_check", { simple: true })).toBe("ok");
    expect(page()).toMatchObject({ position: 1, events: [{ seq: 0 }] });
    const stream = followProfileActivity({
      environment,
      now,
      cursor,
      intervalMs: 50,
      signal: new AbortController().signal,
    });
    expect(await stream.next()).toMatchObject({ value: { position: 1, events: [] } });
    slow.close();
    const end = event(1, { phase: "completed" });
    store.append([end]);
    const expected = { position: 2, events: [end], gap: false };
    expect(page({ cursor })).toMatchObject(expected);
    expect(await stream.next()).toMatchObject({ value: expected });
    db.pragma("wal_checkpoint(TRUNCATE)");
    expect(await stream.next()).toMatchObject({ value: { position: 2, events: [] } });
    await stream.return();
    store.close();
  });

  it("recusa truncamento de uma página fora da consulta mesmo com WAL válido", () => {
    const { db } = fixture();
    db.exec("CREATE TABLE tail(x); INSERT INTO tail VALUES(zeroblob(16384))");
    const size = Number(db.pragma("page_size", { simple: true }));
    db.close();
    const main = readFileSync(path);
    const writer = new Database(path);
    writer.exec("INSERT INTO state_meta(key,value) VALUES('probe','x')");
    const wal = readFileSync(path + "-wal");
    writer.close();
    writeFileSync(path, main.subarray(0, -size));
    rejected("format");
    writeFileSync(path + "-wal", wal);
    writeFileSync(path + "-shm", Buffer.alloc(32768));
    const before = contents(dir);
    rejected("format");
    expect(contents(dir)).toEqual(before);
  });

  it("não recria auxiliares quando o último produtor fecha antes do primeiro SELECT", () => {
    const { db } = fixture();
    let closed: ReturnType<typeof contents> | undefined;
    rejected("busy", {
      now: () => {
        db.close();
        closed = contents(dir);
        return time;
      },
    });
    expect(closed?.map((file) => file.name)).toEqual(["state.db"]);
    expect(contents(dir)).toEqual(closed);
    expect(page().position).toBe(0);
  });

  it("recusa troca por uma base truncada depois de uma leitura válida", () => {
    const { db } = fixture();
    expect(page().position).toBe(0);
    let replaced: ReturnType<typeof contents> | undefined;
    rejected("busy", {
      now: () => {
        db.close();
        unlinkSync(path);
        writeFileSync(path, Buffer.alloc(1));
        writeFileSync(path + "-wal", privateText);
        writeFileSync(path + "-shm", Buffer.alloc(32768));
        replaced = contents(dir);
        return time;
      },
    });
    expect(contents(dir)).toEqual(replaced);
    rejected("format");
    expect(contents(dir)).toEqual(replaced);
  });

  it.each(["DELETE", "WAL"])(
    "mantém o lock POSIX do escritor no mesmo processo no modo %s",
    (mode) => {
      const { db } = fixture();
      expect(db.pragma("journal_mode=" + mode, { simple: true })).toBe(mode.toLowerCase());
      db.exec("BEGIN IMMEDIATE");
      function contender() {
        const result = spawnSync(
          process.execPath,
          [
            "--eval",
            `
        const db=new (require("better-sqlite3"))(process.argv[1],{fileMustExist:true,timeout:0});
        try { db.exec(process.argv[2]); }
        catch(error) { if(error.code!=="SQLITE_BUSY") throw error; process.exitCode=17; }
        finally { db.close(); }
      `,
            path,
            mode === "WAL"
              ? "PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; ROLLBACK"
              : "BEGIN IMMEDIATE; ROLLBACK",
          ],
          { encoding: "utf8", timeout: 5000 },
        );
        expect(result.stderr).toBe("");
        return result.status;
      }
      try {
        expect(contender()).toBe(17);
        expect(page().position).toBe(0);
        expect(contender()).toBe(17);
      } finally {
        db.exec("ROLLBACK");
        db.close();
      }
      expect(contender()).toBe(0);
    },
    20_000,
  );

  it("distingue acesso, disputa e armazenamento pelos códigos SQLite inclusive os estendidos", () => {
    fixture();
    const errors = [
      ["SQLITE_BUSY_RECOVERY", "busy"],
      ["SQLITE_LOCKED_SHAREDCACHE", "busy"],
      ["SQLITE_IOERR_READ", "storage"],
      ["SQLITE_CANTOPEN_ISDIR", "access"],
      ["SQLITE_READONLY_CANTLOCK", "access"],
      [5 | (2 << 8), "busy"],
      [6, "busy"],
      [266, "storage"],
      [14, "access"],
      [26, "format"],
    ] as const;
    for (const [code, expected] of errors) {
      const fault =
        typeof code === "number" ? { code: "ERR_SQLITE_ERROR", errcode: code } : { code };
      rejected(expected, {
        now: () => {
          throw Object.assign(new Error(privateText), fault);
        },
      });
    }
  });

  it("descarta a fotografia se outro processo inicia um WAL durante uma abertura sem auxiliares", () => {
    fixture().db.close();
    const clock = () => {
      const { store, event } = fixture();
      store.append([event(0)]);
      return time;
    };
    rejected("busy", { now: clock });
    expect(page().position).toBe(1);
  });

  it("recusa WAL incompleto sem reconstruir arquivos auxiliares ou devolver uma fotografia antiga", () => {
    fixture().db.close();
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      writeFileSync(path + suffix, privateText);
      const previous = contents(dir);
      rejected("busy");
      expect(contents(dir)).toEqual(previous);
      unlinkSync(path + suffix);
    }
  });

  it("lê o perfil padrão com caracteres reservados no diretório sem confundir opções de URI", () => {
    const base = join(root, "a ?mode=rw#%2f");
    const env = { LOHRA_HOME: base };
    expect(readProfileActivity({ environment: env })).toBeNull();
    expect(readdirSync(root)).toEqual([]);
    path = stateDatabasePath(env);
    const { db, store, event } = fixture();
    store.append([event(0)]);
    expect(page({ environment: env }).position).toBe(1);
    db.close();
    const previous = contents(base);
    expect(page({ environment: env }).position).toBe(1);
    expect(contents(base)).toEqual(previous);
  });

  it("limita a leitura ao caminho autorizado, inclusive nos auxiliares do SQLite", () => {
    for (const profile of ["", "../azul", privateText + "/azul"]) {
      rejected("profile", { environment: { ...environment, LOHRA_PROFILE: profile } });
    }
    for (const base of ["file:other", "./relative", join(root, "profiles", "azul")]) {
      rejected("profile", { environment: { LOHRA_HOME: base } });
    }
    const { db } = fixture();
    db.close();
    chmodSync(path, 0);
    try {
      rejected("access");
    } finally {
      chmodSync(path, 0o600);
    }
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      symlinkSync(join(root, privateText), path + suffix);
      rejected("access");
      unlinkSync(path + suffix);
    }
    const moved = join(root, "other");
    renameSync(path, moved);
    symlinkSync(moved, path);
    rejected("access");
    unlinkSync(path);
    linkSync(moved, path);
    rejected("access");
    unlinkSync(path);
    renameSync(moved, path);
    renameSync(join(root, "profiles"), moved);
    symlinkSync(moved, join(root, "profiles"));
    rejected("access");
  });

  it("vincula a posição ao perfil, sessão e geração e recusa cursores adulterados", () => {
    const { db, event, store, session } = fixture();
    store.append([event(0), event(1, { session: new ActivityId("session") })]);
    const all = page();
    const scoped = page({ session });
    expect(scoped).toMatchObject({
      events: [{ seq: 0 }],
      state: [{ event: { seq: 0 } }],
      position: 2,
    });
    rejected("cursor", { session, cursor: all.cursor });
    rejected("cursor", { cursor: scoped.cursor });
    rejected("cursor", { session: String(page().events[1]?.session), cursor: scoped.cursor });
    for (const cursor of [
      "",
      "1",
      privateText,
      "0".repeat(300),
      all.cursor + "0",
      all.cursor.slice(0, -1) + (all.cursor.endsWith("0") ? "1" : "0"),
      2 as unknown as string,
    ]) {
      rejected("cursor", { cursor });
    }
    store.close();
    db.close();
    const other = { ...environment, LOHRA_PROFILE: "verde" };
    mkdirSync(join(root, "profiles", "verde"));
    copyFileSync(path, stateDatabasePath(other));
    rejected("cursor", { environment: other, cursor: all.cursor });
    expect(page({ session, cursor: scoped.cursor }).events).toEqual([]);
    unlinkSync(path);
    fixture();
    rejected("cursor", { cursor: all.cursor });
  });

  it("avança por página após expiração e reconstrói só o que ainda existe", () => {
    const { store, event } = fixture({ history: { maxItems: 3, maxAgeMs: 20 } });
    store.append([event(0)]);
    const first = page();
    store.append([event(1, { phase: "waiting" })]);
    time += 20;
    expect(page({ cursor: first.cursor })).toMatchObject({
      gap: true,
      events: [],
      position: 2,
      state: [{ status: "open", startedAtMs: 990, event: { phase: "waiting" } }],
    });
    const added = [
      event(2, { phase: "completed" }),
      event(3, { call: new ActivityId("call") }),
      event(4, { call: new ActivityId("call") }),
    ];
    store.append(added);
    const head = page({ cursor: first.cursor, limit: 1 });
    expect(head).toMatchObject({ next: 3, more: true, gap: true, position: 5, events: [added[0]] });
    const rest = page({ cursor: head.cursor, limit: 2 });
    expect(rest).toMatchObject({ next: 5, more: false, gap: false, events: added.slice(1) });
    time += 500;
    expect(page({ cursor: head.cursor })).toMatchObject({
      next: 5,
      gap: true,
      stateDropped: 3,
      events: [],
      state: [],
    });
    expect(page({ cursor: rest.cursor })).toMatchObject({ next: 5, gap: false, events: [] });
  });

  it("preserva a ordem e a identidade entre origens e sessões com horários coincidentes", () => {
    const a = fixture(),
      b = fixture();
    const session = new ActivityId("session");
    const first = a.event(0, { session });
    const second = b.event(0, { session });
    const end = a.event(1, { session, phase: "completed" });
    a.store.append([first]);
    b.store.append([second]);
    a.store.append([end]);
    b.store.append([b.event(1)]);
    const filter = String(first.session);
    const head = page({ session: filter, limit: 1 });
    expect(head.events).toEqual([first]);
    expect(head.state.map((row) => row.event)).toEqual([second, end]);
    const tail = page({ session: filter, limit: 2, cursor: head.cursor });
    expect(tail.events).toEqual([second, end]);
    expect(tail).toMatchObject({ position: 4, next: 4, more: false });
    expect(page({ session: filter, cursor: tail.cursor }).events).toEqual([]);
  });

  it("omite todo o prefixo perdido quando as origens têm prazos diferentes", () => {
    const first = fixture();
    const short = fixture({ history: { maxAgeMs: 1 } });
    first.store.append([first.event(0)]);
    short.store.append([short.event(0)]);
    first.store.append([first.event(1), first.event(2)]);
    time++;
    const snap = page({ limit: 1 });
    expect(snap).toMatchObject({ events: [{ seq: 1 }], gap: true, next: 3, more: true });
    expect(page({ cursor: snap.cursor, limit: 1 })).toMatchObject({
      events: [{ seq: 2 }],
      gap: false,
      next: 4,
      more: false,
    });
    expect(snap.state).toHaveLength(2);
  });

  it("recusa índices que misturem sessões e payload incompatível sem revelar seu conteúdo", () => {
    const { db, event, store, session } = fixture();
    store.append([event(0)]);
    const another = event(0, { session: new ActivityId("session") });
    db.prepare("UPDATE activity_events SET payload=?").run(JSON.stringify(another));
    rejected("format", { session });
    db.prepare("UPDATE activity_events SET payload=?").run(JSON.stringify(event(0)));
    db.prepare("UPDATE activity_state SET payload=?").run(JSON.stringify(another));
    rejected("format", { session });
    db.prepare("UPDATE activity_state SET payload=?").run(
      JSON.stringify({ ...another, privateText }),
    );
    rejected("format");
  });

  it("vê os commits no WAL após queda e preserva o esquema e os dados", () => {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        `
      import {openStateDatabase} from "./src/state/connection.ts";
      import {ActivityId,projectActivity} from "./src/watch/activity.ts";
      import {ActivityStore} from "./src/watch/store.ts";
      const {database}=openStateDatabase(process.argv[1]);
      const profile=new ActivityId("profile");
      const store=new ActivityStore(database,{profile,now:()=>1000,leaseMs:100});
      const receipt=store.append([projectActivity({
        origin:new ActivityId("origin"),seq:0,occurredAtMs:990,
        profile,session:new ActivityId("session"),turn:new ActivityId("turn"),
        task:new ActivityId("task"),agent:new ActivityId("agent"),attemptId:new ActivityId("attempt"),
        relation:"root",subject:"task",phase:"started"
      })]);
      if(receipt.position===1)process.exit(17);
    `,
        path,
      ],
      { encoding: "utf8", timeout: 8000 },
    );
    expect(result.status, result.stderr).toBe(17);
    const wal = readFileSync(path + "-wal");
    expect(wal.byteLength).toBeGreaterThan(0);
    const main = readFileSync(path);
    time = 1100;
    expect(page()).toMatchObject({
      position: 1,
      events: [{ seq: 0 }],
      state: [{ status: "no_signal", startedAtMs: 990 }],
    });
    expect(readFileSync(path).equals(main)).toBe(true);
    expect(readFileSync(path + "-wal").equals(wal)).toBe(true);
    appendFileSync(path + "-wal", Buffer.alloc(11));
    expect(page()).toMatchObject({ position: 1, events: [{ seq: 0 }] });
  }, 15_000);

  it("permite terminar entre captura e seguimento e matar o leitor lento sem travar o produtor", async () => {
    const { db, store, event } = fixture();
    const receipt = store.append([event(0)]);
    const before = databaseState(db);
    const fast = readerProcess();
    const slow = readerProcess();
    try {
      const [a, b] = await Promise.all([fast.read(), slow.read()]);
      expect(a).toMatchObject({
        position: receipt.position,
        state: [{ status: "open", startedAtMs: 990 }],
      });
      expect(b).toEqual(a);
      expect(databaseState(db)).toEqual(before);
      const second = new ActivityId("call");
      const batch = [
        event(1, { call: second }),
        event(2, { call: second, phase: "failed" }),
        event(3, { phase: "completed" }),
      ];
      const commit = store.append(batch);
      const changed = databaseState(db);
      const middle = await fast.read(a.cursor);
      expect(middle).toMatchObject({ next: 3, position: commit.position, more: true });
      const resumed = readerProcess();
      try {
        const tail = await resumed.read(middle.cursor);
        expect(tail).toMatchObject({ next: 4, more: false, gap: false });
        expect([...middle.events, ...tail.events]).toEqual(batch);
        expect((await fast.read(tail.cursor)).events).toEqual([]);
        expect(databaseState(db)).toEqual(changed);
        let cursor = tail.cursor;
        const start = performance.now();
        for (let i = 4; i < 100; i += 2) {
          const call = new ActivityId("call");
          const pair = [event(i, { call }), event(i + 1, { call, phase: "completed" })];
          const last = store.append(pair);
          const state = databaseState(db);
          const result = await fast.read(cursor);
          expect(result).toMatchObject({
            position: last.position,
            events: pair,
            gap: false,
            more: false,
          });
          expect(databaseState(db)).toEqual(state);
          cursor = result.cursor;
          if (i === 50) {
            const behind = await slow.read(b.cursor);
            expect(behind).toMatchObject({ gap: true, position: last.position, more: true });
            expect(behind.state).toHaveLength(8);
            expect(behind.state.every((s) => s.status === "ended")).toBe(true);
            expect(await slow.stop()).toEqual([null, "SIGKILL"]);
          }
        }
        expect(page({ cursor })).toMatchObject({ position: 100, events: [], gap: false });
        console.info("leitura #1320", { durationMs: performance.now() - start, ...fast.metrics() });
      } finally {
        await resumed.stop();
      }
    } finally {
      await Promise.all([fast.stop(), slow.stop()]);
      store.close();
    }
  }, 30_000);
});

function databaseState(db: Database.Database) {
  return {
    version: db.pragma("data_version", { simple: true }),
    schema: db.pragma("schema_version", { simple: true }),
    leases: db.prepare("SELECT * FROM workflow_run_locks").all(),
    fences: db.prepare("SELECT * FROM workflow_run_fence").all(),
    sessions: db.prepare("SELECT * FROM sessions").all(),
  };
}

function readerProcess() {
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      `
    import {readProfileActivity} from "./src/watch/reader.ts";
    const environment=JSON.parse(process.argv[1]);
    const baseline=process.memoryUsage().rss;
    process.on("message", ({cursor,time})=>{
      const start=performance.now();
      const result=readProfileActivity({environment,cursor,now:()=>time,limit:2});
      process.send({result,durationMs:performance.now()-start,rss:process.memoryUsage().rss,baseline});
    });
  `,
      JSON.stringify(environment),
    ],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  const exit = once(child, "exit");
  const times: number[] = [];
  let rss = 0;
  let growth = 0;
  return {
    async read(cursor?: string) {
      const ready = once(child, "message", { signal: AbortSignal.timeout(8000) });
      child.send({ cursor, time });
      const [value] = (await ready) as [
        { result: ActivityPage; durationMs: number; rss: number; baseline: number },
      ];
      expect(JSON.stringify(value.result)).not.toContain(privateText);
      times.push(value.durationMs);
      rss = Math.max(rss, value.rss);
      growth = Math.max(growth, value.rss - value.baseline);
      return value.result;
    },
    metrics: () => ({
      samples: times.length,
      p95ms: times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1],
      rss,
      growth,
    }),
    stop() {
      if (!child.killed) child.kill("SIGKILL");
      return exit;
    },
  };
}
