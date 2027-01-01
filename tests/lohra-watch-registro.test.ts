import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readActivity } from "../src/state/activity.js";
import { openStateDatabase } from "../src/state/connection.js";
import { LockRepository } from "../src/state/locks.js";
import { ActivityId, projectActivity } from "../src/watch/activity.js";
import { ActivityStore, type ActivityStoreOptions } from "../src/watch/store.js";
import { ActivityWriter } from "../src/watch/writer.js";
import { ActivityProducer } from "../src/watch/producer.js";

const secret = "ERRO_PRIVADO_1319";
let tool = {
  origin: new ActivityId("origin"),
  profile: new ActivityId("profile"),
  session: new ActivityId("session"),
  turn: new ActivityId("turn"),
  task: new ActivityId("task"),
  agent: new ActivityId("agent"),
  attemptId: new ActivityId("attempt"),
  relation: "root",
  subject: "tool",
  tool: "mcp",
  call: new ActivityId("call"),
  occurredAtMs: 1980,
  phase: "started",
} as const;
beforeEach(() => {
  tool = { ...tool, origin: new ActivityId("origin") };
});
const event = (seq: number, fields: object = {}) => projectActivity({ ...tool, seq, ...fields });
const files: string[] = [];
const connections: Database.Database[] = [];
function open(path: string) {
  const { database } = openStateDatabase(path, {
    environment: { LOHRA_SQLITE_BUSY_TIMEOUT_MS: "0" },
  });
  connections.push(database);
  return database;
}
function fixture(options: Partial<ActivityStoreOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "activity-"));
  files.push(dir);
  const path = join(dir, "state.db");
  const db = open(path);
  let time = 2000;
  const now = () => time;
  const config = {
    profile: tool.profile,
    now,
    leaseMs: 100,
    history: { maxAgeMs: 50, maxItems: 2 },
    state: { maxAgeMs: 500 },
    ...options,
  };
  const make = () => new ActivityStore(db, config);
  return {
    path,
    db,
    now,
    config,
    make,
    set: (ms: number) => {
      time = ms;
    },
    read: () => readActivity(db, { now }),
  };
}
afterEach(() => {
  for (const db of connections.splice(0)) if (db.open) db.close();
  for (const dir of files.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scalar(db: Database.Database, sql: string): number {
  return Number(db.prepare(sql).pluck().get());
}

describe("registro de atividade (#1319)", () => {
  it("preserva o início da ferramenta além do histórico e lê o término em outro processo", () => {
    const { path, db, make, now, set, read } = fixture();
    const store = make();
    expect(store.append([event(0), event(1, { phase: "waiting" })])).toEqual({
      position: 2,
      accepted: 2,
    });
    set(2070);
    store.heartbeat();
    set(2140);
    store.heartbeat();
    const secondProcess = () => {
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "--eval",
          `
        import Database from "better-sqlite3";
        import {readActivity} from "./src/state/activity.ts";
        const db=new Database(process.argv[1],{readonly:true});
        console.log(JSON.stringify(readActivity(db,{now:()=>2140,after:2})));
        db.close();
      `,
          path,
        ],
        { encoding: "utf8", timeout: 8000 },
      );
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout) as ReturnType<typeof readActivity>;
    };
    expect(read()).toMatchObject({ events: [], gap: true, position: 2 });
    expect(secondProcess()).toMatchObject({
      events: [],
      gap: false,
      position: 2,
      state: [{ startedAtMs: 1980, status: "open", event: { phase: "waiting" } }],
    });
    store.append([event(2, { phase: "failed", occurredAtMs: now() })]);
    store.close();
    expect(secondProcess()).toMatchObject({
      events: [{ seq: 2 }],
      position: 3,
      state: [{ startedAtMs: 1980, status: "ended", event: { phase: "failed" } }],
    });
    expect(scalar(db, "SELECT count(*) FROM activity_events")).toBe(1);
  }, 20_000);

  it("deduplica replay, recusa salto ou conflito e não avança posição sob rollback", () => {
    const { db, make, read } = fixture();
    const store = make();
    expect(store.append([event(0), event(0)])).toEqual({ position: 1, accepted: 1 });
    expect(store.append([event(0)])).toEqual({ position: 1, accepted: 0 });
    expect(() => store.append([event(0, { phase: "failed" })])).toThrow("sequence");
    expect(() => store.append([event(1), event(3)])).toThrow("sequence");
    expect(() => store.append([event(1, { origin: new ActivityId("origin") })])).toThrow("origin");
    expect(read()).toMatchObject({ position: 1, events: [{ seq: 0 }] });
    db.exec(
      "CREATE TRIGGER fail AFTER INSERT ON activity_events WHEN NEW.seq=2 BEGIN SELECT RAISE(ABORT, 'falha'); END",
    );
    expect(() => store.append([event(1), event(2)])).toThrow();
    expect(read()).toMatchObject({
      position: 1,
      state: [{ event: { seq: 0 } }],
      events: [{ seq: 0 }],
    });
    db.exec("DROP TRIGGER fail");
    expect(store.append([event(1), event(2)])).toEqual({ position: 3, accepted: 2 });
    expect(() => store.append([event(0)])).toThrow("sequence");
    expect(read()).toMatchObject({ position: 3, gap: true, events: [{ seq: 1 }, { seq: 2 }] });
  });

  it("impede outro escritor, revalida fence antes do commit, expira sem nova gravação e reinicia com outra origem", () => {
    const { path, db, make, config, set, read } = fixture();
    const store = make();
    const first = event(0);
    store.append([first]);
    const contender = new ActivityStore(open(path), config);
    expect(() => contender.append([first])).toThrow("ownership");
    db.exec(
      "CREATE TRIGGER replace_owner AFTER INSERT ON activity_events BEGIN UPDATE workflow_run_fence SET fence=fence+1; END",
    );
    expect(() => store.append([event(1)])).toThrow("ownership");
    expect(read().position).toBe(1);
    db.exec("DROP TRIGGER replace_owner");
    set(2100);
    expect(read()).toMatchObject({ state: [{ status: "no_signal" }], events: [], gap: true });
    expect(() => {
      store.heartbeat();
    }).toThrow("ownership");
    expect(() => store.append([event(1)])).toThrow("ownership");
    const lock = new LockRepository(db);
    const runId = "watch:" + String(first.origin);
    expect(lock.acquireRunLease(runId, "other", 2.1, 1)).toBe(2);
    store.close();
    expect(scalar(db, "SELECT count(*) FROM workflow_run_locks WHERE holder='other'")).toBe(1);
    expect(read().state[0]?.status).toBe("no_signal");
    const next = event(0, { origin: new ActivityId("origin") });
    expect(contender.append([next])).toMatchObject({ position: 2 });
    expect(read().state.map((s) => s.event.origin)).toEqual([first.origin, next.origin]);
  });

  it("separa perfis, sessões, chamadas simultâneas e pagina por posição", () => {
    const { db, now, make } = fixture({ history: { maxItems: 5 } });
    const store = make();
    const alternate = { session: new ActivityId("session"), call: new ActivityId("call") };
    const second = event(1, alternate);
    store.append([
      event(0),
      second,
      event(2, { ...alternate, phase: "completed" }),
      event(3, { phase: "cancel_requested", subject: "task", call: undefined, tool: undefined }),
    ]);
    expect(readActivity(db, { now, limit: 2 })).toMatchObject({
      next: 2,
      more: true,
      position: 4,
      events: [{ seq: 0 }, { seq: 1 }],
    });
    expect(readActivity(db, { now, after: 2 })).toMatchObject({
      next: 4,
      more: false,
      events: [{ seq: 2 }, { seq: 3 }],
    });
    expect(readActivity(db, { now, session: String(second.session) })).toMatchObject({
      events: [{ seq: 1 }, { seq: 2 }],
      state: [{ event: { seq: 2 }, status: "ended" }],
    });
    expect(
      readActivity(db, { now, session: String(event(0).session) }).state.map((s) => s.status),
    ).toEqual(["open", "open"]);
    expect(() => store.append([event(4, { profile: new ActivityId("profile") })])).toThrow(
      "profile",
    );
    expect(fixture().read()).toMatchObject({ position: 0, state: [], events: [] });
  });

  it("limita bytes, itens, idade e metadados abandonados inclusive com horário de origem futuro", () => {
    const { db, path, make, read, set } = fixture({
      history: { maxItems: 10, maxBytes: 1200, maxAgeMs: 20 },
      state: { maxItems: 3, maxBytes: 1600, maxAgeMs: 200 },
    });
    const before = statSync(path).size;
    for (let i = 0; i < 12; i++) {
      const store = make();
      store.append([
        event(0, { origin: new ActivityId("origin"), occurredAtMs: 8_640_000_000_000_000 }),
      ]);
      if (i < 10) store.close();
    }
    const usage = (table: string) => ({
      bytes: scalar(db, "SELECT sum(bytes) FROM " + table),
      count: scalar(db, "SELECT count(*) FROM " + table),
    });
    const history = usage("activity_events");
    const state = usage("activity_state");
    expect(history.bytes).toBeLessThanOrEqual(1200);
    expect(history.count).toBeGreaterThan(0);
    expect(history.count).toBeLessThan(10);
    expect(state.bytes).toBeLessThanOrEqual(1600);
    expect(state.count).toBeGreaterThan(0);
    expect(state.count).toBeLessThan(3);
    expect(read().stateDropped).toBe(12 - state.count);
    expect(read().gap).toBe(true);
    for (const table of ["activity_origins", "workflow_run_locks", "workflow_run_fence"])
      expect(scalar(db, "SELECT count(*) FROM " + table)).toBeLessThanOrEqual(3);
    db.pragma("wal_checkpoint(TRUNCATE)");
    expect(statSync(path).size - before).toBeLessThan(512 * 1024);
    set(2200);
    expect(read()).toMatchObject({ events: [], state: [], position: 12, gap: true });
    make().append([event(0)]);
    for (const table of [
      "activity_origins",
      "activity_events",
      "activity_state",
      "workflow_run_locks",
      "workflow_run_fence",
    ])
      expect(scalar(db, "SELECT count(*) FROM " + table)).toBe(1);
  });

  it("privilegia ações abertas sob o limite de itens sem transformar recusa em execução", () => {
    const { make, read } = fixture({ state: { maxItems: 2 } });
    const store = make();
    const cancelled = new ActivityId("call");
    const refused = new ActivityId("call");
    store.append([
      event(0),
      event(1, { call: cancelled, phase: "cancelled" }),
      event(2, { call: refused, phase: "evaluating" }),
      event(3, { call: refused, phase: "refused" }),
    ]);
    expect(read()).toMatchObject({
      stateDropped: 1,
      state: [
        { event: { seq: 0 }, status: "open" },
        { event: { seq: 3 }, startedAtMs: null, status: "ended" },
      ],
    });
  });

  it("só aceita projeções autênticas e não persiste segredos nem em falhas", () => {
    const { path, db, make, read } = fixture();
    const store = make();
    const first = event(0, { error: secret, args: secret });
    for (const fake of [
      { ...first },
      { ...first, tool: secret },
      { ...first, extra: secret },
      new Proxy(first, {}),
    ]) {
      expect(() => store.append([Object.freeze(fake) as typeof first])).toThrow("projection");
    }
    expect(() => store.append([projectActivity({})])).toThrow("projection");
    const failure = event(1, { call: secret, error: secret });
    store.append([first, failure, event(2, { phase: "failed", error: secret })]);
    expect(read().events[0]).toMatchObject({ subject: "observation", reason: "invalid_activity" });
    db.pragma("wal_checkpoint(TRUNCATE)");
    expect(readFileSync(path).includes(secret)).toBe(false);
  });

  it("mantém banco anterior e sinaliza fila cheia ou registro indisponível sem repetir ações", async () => {
    const { db, path, config } = fixture();
    db.exec(
      "INSERT INTO sessions(id,source,started_at) VALUES ('before','chat',1); DROP TABLE activity_state; DROP TABLE activity_events; DROP TABLE activity_origins; DROP TABLE activity_clock",
    );
    db.close();
    const migrated = open(path);
    expect(scalar(migrated, "SELECT count(*) FROM sessions WHERE id='before'")).toBe(1);
    const writer = new ActivityWriter(path, { ...config, capacity: 1 });
    const started = event(0);
    const first = writer.publish(started);
    expect(await writer.publish(event(1))).toBe(false);
    expect(writer.failure).toBe("capacity");
    expect(await first).toBe(true);
    writer.close();
    const locked = new ActivityWriter(path, config);
    migrated.exec("BEGIN IMMEDIATE");
    try {
      expect(await locked.publish(event(0, { origin: new ActivityId("origin") }))).toBe(false);
      expect(locked.failure).toBe("storage");
    } finally {
      migrated.exec("ROLLBACK");
      locked.close();
    }
    const missing = new ActivityWriter(join(path, "absent"), config);
    expect(await missing.publish(event(0))).toBe(false);
    expect(missing.failure).toBe("storage");
    missing.close();
    expect(readActivity(migrated, { now: config.now }).events).toEqual([
      started,
      {
        version: 1,
        origin: started.origin,
        seq: 1,
        occurredAtMs: 2000,
        subject: "observation",
        phase: "gap",
        reason: "capacity",
      },
    ]);
  });

  it("conecta o produtor opcional por lote e conclui sem leitor", async () => {
    const { path, config, read } = fixture();
    const writer = new ActivityWriter(path, config);
    const producer = new ActivityProducer({ publish: writer.publish, now: config.now });
    producer.emit(tool, tool);
    producer.emit(tool, { ...tool, phase: "failed" });
    await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
    writer.close();
    expect(writer.failure).toBeUndefined();
    expect(producer.failure).toBeUndefined();
    expect(read()).toMatchObject({
      position: 2,
      state: [{ status: "ended", event: { phase: "failed" } }],
    });
  });

  it("não rouba a vaga de uma origem ativa com relógio recuado nem admite uma origem antiga após compactar", () => {
    const { db, make, read, set } = fixture({ state: { maxItems: 1, maxAgeMs: 110 } });
    const first = make();
    const original = event(0);
    first.append([original]);
    const second = make();
    const fresh = event(0, { origin: new ActivityId("origin") });
    set(1900);
    expect(() => second.append([fresh])).toThrow("capacity");
    set(2010);
    expect(() => second.append([fresh])).toThrow("capacity");
    first.heartbeat();
    expect(read()).toMatchObject({ position: 1, state: [{ event: { seq: 0 }, status: "open" }] });
    set(2120);
    second.append([fresh]);
    expect(scalar(db, "SELECT count(*) FROM activity_origins")).toBe(1);
    set(2300);
    expect(() => make().append([original])).toThrow("ownership");
    expect(() => make().append([event(0)])).toThrow("ownership");
    expect(read()).toMatchObject({ position: 2, state: [] });
  });

  it("recusa estado adulterado e eventos reidratados sem propagar dados livres", () => {
    const { db, make, read } = fixture();
    const store = make();
    store.append([event(0)]);
    expect(() => store.append(read().events)).toThrow("projection");
    db.prepare("UPDATE activity_state SET payload=?").run(
      JSON.stringify({ ...event(0), extra: secret }),
    );
    expect(read).toThrow("activity: payload");
  });

  it("não estende posse no limite por arredondamento de segundos e desfaz o primeiro lote", () => {
    const { make, db, read, set } = fixture();
    const store = make();
    db.exec(
      "CREATE TRIGGER ignore_state BEFORE INSERT ON activity_state BEGIN SELECT RAISE(IGNORE); END",
    );
    expect(() => store.append([event(0)])).toThrow("storage");
    expect(read()).toMatchObject({ position: 0, state: [], events: [] });
    expect(scalar(db, "SELECT count(*) FROM workflow_run_locks")).toBe(0);
    db.exec("DROP TRIGGER ignore_state");
    set(2027);
    store.append([event(0)]);
    set(2127);
    expect(read().state[0]?.status).toBe("no_signal");
    expect(() => store.append([event(1)])).toThrow("ownership");
  });

  it("reconhece saída de um processo sem close e aceita o novo produtor com sequência zero", () => {
    const { path, read, set } = fixture();
    const run = (time: number) => {
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "--eval",
          `
        import Database from "better-sqlite3";
        import {ActivityId,projectActivity} from "./src/watch/activity.ts";
        import {ActivityStore} from "./src/watch/store.ts";
        const profile=new ActivityId("profile");
        const db=new Database(process.argv[1],{fileMustExist:true,timeout:0});
        const store=new ActivityStore(db,{profile,now:()=>Number(process.argv[2]),leaseMs:50});
        const event=projectActivity({
          origin:new ActivityId("origin"),seq:0,occurredAtMs:2000,
          profile,session:new ActivityId("session"),turn:new ActivityId("turn"),
          task:new ActivityId("task"),agent:new ActivityId("agent"),attemptId:new ActivityId("attempt"),
          relation:"root",subject:"task",phase:"started",
        });
        store.append([event]);
        process.exit(17);
      `,
          path,
          String(time),
        ],
        { encoding: "utf8", timeout: 8000 },
      );
      expect(result.status, result.stderr).toBe(17);
    };
    run(2000);
    expect(read().state[0]?.status).toBe("open");
    set(2050);
    expect(read().state[0]?.status).toBe("no_signal");
    run(2050);
    const snapshot = read();
    expect(snapshot.state.map((s) => s.status)).toEqual(["no_signal", "open"]);
    expect(snapshot.events.map((e) => e.seq)).toEqual([0, 0]);
    expect(snapshot.events[0]?.origin).not.toBe(snapshot.events[1]?.origin);
  }, 20_000);

  it("confirma a escrita sem esperar o fim de uma leitura WAL anterior", async () => {
    const { path, db, config, read } = fixture();
    const writer = new ActivityWriter(path, config);
    db.exec("BEGIN");
    try {
      expect(scalar(db, "SELECT position FROM activity_clock")).toBe(0);
      expect(await writer.publish(event(0))).toBe(true);
      expect(scalar(db, "SELECT position FROM activity_clock")).toBe(0);
    } finally {
      db.exec("ROLLBACK");
      writer.close();
    }
    expect(read()).toMatchObject({ position: 1, state: [{ status: "no_signal" }] });
  });

  it("limita lotes, configuração e páginas inclusive quando nem uma projeção cabe", () => {
    const { db, make, read, config } = fixture({
      history: { maxBytes: 1 },
      state: { maxBytes: 1 },
    });
    const store = make();
    expect(() => store.append(Array.from({ length: 65 }, (_, seq) => event(seq)))).toThrow(
      "capacity",
    );
    expect(() => new ActivityStore(db, { ...config, history: { maxAgeMs: Infinity } })).toThrow(
      "capacity",
    );
    expect(() => readActivity(db, { limit: 513 })).toThrow("query");
    store.append([event(0)]);
    expect(read()).toMatchObject({
      state: [],
      events: [],
      position: 1,
      stateDropped: 1,
      gap: true,
    });
  });
});

describe("retenção após troca de posse (#1319)", () => {
  function transfers(maxItems: number) {
    const ctx = fixture({ state: { maxItems, maxAgeMs: 500 } });
    const locks = new LockRepository(open(ctx.path));
    const enroll = () => {
      const store = ctx.make();
      const first = event(0, { origin: new ActivityId("origin") });
      store.append([first]);
      return { store, key: "watch:" + String(first.origin) };
    };
    const count = () => [
      scalar(ctx.db, "SELECT count(*) FROM activity_origins"),
      scalar(ctx.db, "SELECT count(*) FROM workflow_run_locks WHERE run_id LIKE 'watch:%'"),
      scalar(ctx.db, "SELECT count(*) FROM workflow_run_fence WHERE run_id LIKE 'watch:%'"),
    ];
    function owner(key: string) {
      return ctx.db
        .prepare(
          `SELECT holder, fence FROM workflow_run_locks JOIN workflow_run_fence
        USING (run_id) WHERE run_id=?`,
        )
        .get(key);
    }
    return { ...ctx, locks, enroll, count, owner };
  }

  it.each(["vencido", "liberado", "sem close"])(
    "respeita a cota em sete trocas com sucessor %s",
    (mode) => {
      const { locks, enroll, count, owner, set, now } = transfers(1);
      expect(locks.acquireRunLease("workflow", "externo", 2, 1)).toBe(1);
      for (let i = 0; i < 7; i++) {
        const { key, store } = enroll();
        expect(count()).toEqual([1, 1, 1]);
        set(now() + 101);
        expect(locks.acquireRunLease(key, "sucessor", now() / 1000, 1)).toBe(2);
        if (mode !== "sem close") store.close();
        expect(owner(key)).toEqual({ holder: "sucessor", fence: 2n });
        if (mode === "liberado")
          expect(locks.releaseRunLeaseAtFence(key, "sucessor", 2)).toBe(true);
        set(now() + 1100);
      }
      expect(owner("workflow")).toEqual({ holder: "externo", fence: 1n });
    },
  );

  it.each([2, 8])(
    "preserva o sucessor na expiração da ação sem bloquear a renovação em %i vagas",
    (capacity) => {
      const { enroll, count, owner, set, locks, read } = transfers(capacity);
      const a = enroll();
      set(2100);
      expect(locks.acquireRunLease(a.key, "sucessor", 2.1, 1)).toBe(2);
      a.store.close();
      set(2450);
      const b = enroll();
      set(2500);
      b.store.heartbeat();
      expect(read()).toMatchObject({ position: 2, state: [{ status: "open" }], stateDropped: 1 });
      if (capacity === 2) {
        expect(enroll).toThrow("capacity");
        expect(read().position).toBe(2);
        expect(count()).toEqual([2, 2, 2]);
        b.store.close();
      }
      enroll();
      expect(read().position).toBe(3);
      expect(count()).toEqual(capacity === 2 ? [2, 2, 2] : [3, 3, 3]);
      expect(owner(a.key)).toEqual({ holder: "sucessor", fence: 2n });
      set(3100);
      enroll();
      expect(count()).toEqual([1, 1, 1]);
      expect(owner(a.key)).toBeUndefined();
    },
  );

  it.each([0.4, 0.4004])(
    "respeita o vencimento do sucessor em segundos sem arredondar sua posse de %f s",
    (ttl) => {
      const { enroll, count, owner, set, locks, read } = transfers(1);
      const a = enroll();
      set(2100);
      expect(locks.acquireRunLease(a.key, "sucessor", 2.1, ttl)).toBe(2);
      a.store.close();
      set(2500);
      if (ttl > 0.4) {
        expect(enroll).toThrow("capacity");
        expect(owner(a.key)).toEqual({ holder: "sucessor", fence: 2n });
        expect(read()).toMatchObject({ position: 1, state: [] });
        set(2501);
      }
      enroll();
      expect(owner(a.key)).toBeUndefined();
      expect(count()).toEqual([1, 1, 1]);
    },
  );

  it("reverte a inscrição se o banco não remover a posse vencida e permite nova tentativa", () => {
    const { enroll, count, owner, set, db, locks, read } = transfers(1);
    const a = enroll();
    set(2100);
    expect(locks.acquireRunLease(a.key, "sucessor", 2.1, 0.4)).toBe(2);
    set(2500);
    db.exec(
      "CREATE TRIGGER keep_expired BEFORE DELETE ON workflow_run_locks BEGIN SELECT RAISE(IGNORE); END",
    );
    expect(enroll).toThrow("storage");
    expect(count()).toEqual([1, 1, 1]);
    expect(read().position).toBe(1);
    expect(owner(a.key)).toEqual({ holder: "sucessor", fence: 2n });
    db.exec("DROP TRIGGER keep_expired");
    enroll();
    expect(owner(a.key)).toBeUndefined();
    expect(count()).toEqual([1, 1, 1]);
  });

  it("aceita a troca no milissegundo exato após a aquisição e após a renovação", () => {
    for (const renew of [false, true]) {
      const { enroll, set, locks, owner } = transfers(1);
      set(renew ? 2000 : 2027);
      const a = enroll();
      if (renew) {
        set(2027);
        a.store.heartbeat();
      }
      expect(locks.acquireRunLease(a.key, "cedo", 2.1269, 1)).toBeNull();
      set(2127);
      expect(locks.acquireRunLease(a.key, "sucessor", 2.127, 1)).toBe(2);
      a.store.close();
      expect(owner(a.key)).toEqual({ holder: "sucessor", fence: 2n });
    }
  });
});
