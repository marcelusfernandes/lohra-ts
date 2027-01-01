import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openStateForEnvironment } from "../src/state/connection.js";
import { CapacityRepository } from "../src/state/capacity-repository.js";
import {
  openCapacityProducer,
  prepareCapacityChange,
  readCapacityProfile,
  type CapacityProducer,
} from "../src/state/capacity-profile.js";

let home: string;
let db: Database.Database;
const connections: Database.Database[] = [];
const children: ChildProcess[] = [];

function open(profile?: string) {
  const { database } = openStateForEnvironment({ LOHRA_HOME: home, LOHRA_PROFILE: profile });
  connections.push(database);
  return database;
}

function reader(database = db) {
  const second = new Database(database.name, { readonly: true, timeout: 0 });
  connections.push(second);
  return second;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lohra-perfil-"));
  db = open();
});

async function kill(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, "exit", { signal: AbortSignal.timeout(10000) });
  child.kill("SIGKILL");
  await exit;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(children.splice(0).map(kill));
  for (const connection of connections.splice(0)) if (connection.open) connection.close();
  rmSync(home, { recursive: true, force: true });
});

async function receive(child: ChildProcess): Promise<unknown> {
  const [result] = (await once(child, "message", {
    signal: AbortSignal.timeout(10000),
  })) as unknown[];
  return result;
}

async function worker() {
  const child = fork("tests/fixtures/capacidade-entre-sessoes/perfil.mjs", [home], {
    execArgv: ["--import", "tsx"],
  });
  children.push(child);
  expect(await receive(child)).toBe("pronto");
  return child;
}

function send(child: ChildProcess, op: string, options: Record<string, unknown> = {}) {
  const reply = receive(child);
  child.send({ op, ...options });
  return reply;
}

function state(database = db) {
  return ["profile", "operations", "control", "producers"].map((table) =>
    database.prepare("SELECT * FROM capacity_" + table + " ORDER BY rowid").all(),
  );
}

function enqueue(producer: CapacityProducer, id: string) {
  const input = { id, kind: "tool" as const, origin: producer.origin, priority: true, root: "P" };
  return producer.repo.enqueue(input);
}

describe("acordo e posse entre produtores", () => {
  it("distingue ausência de desligado e só muda o acordo por decisão explícita", async () => {
    const observer = reader();
    const remote = await worker();
    expect(readCapacityProfile(observer)).toBeNull();
    expect(await send(remote, "read")).toBeNull();
    expect(await send(remote, "open", { configured: 1 })).toBe("CAPACITY_LIMIT_CONFLICT");
    for (const configured of [null, 0, 65, "2", false, 2.5]) {
      expect(await send(remote, "open", { configured })).toBe("CAPACITY_LIMIT_INVALID");
    }
    expect(readCapacityProfile(observer)).toBeNull();
    expect(await send(remote, "open")).toMatch(/^[a-f0-9]{64}$/u);
    expect(readCapacityProfile(observer)).toMatchObject({ ceiling: null, producers: 1 });
    expect(await send(remote, "enqueue")).toBe("CAPACITY_DISABLED");
    const change = prepareCapacityChange(db, null);
    expect(() => {
      change.apply(64);
    }).toThrow("CAPACITY_BUSY");
    expect(await send(remote, "close")).toBe(true);
    change.apply(64);
    expect(() => {
      change.apply(3);
    }).toThrow("CAPACITY_CHANGE_STALE");
    expect(await send(remote, "open")).toBe("CAPACITY_LIMIT_CONFLICT");
    expect(await send(remote, "open", { configured: 1 })).toBe("CAPACITY_LIMIT_CONFLICT");
    expect(await send(remote, "prepare", { expected: 64 })).toBe(true);
    expect(await send(remote, "apply", { configured: 1 })).toBe(true);
    expect(readCapacityProfile(observer)).toMatchObject({ ceiling: 1 });
    const other = open("outro");
    prepareCapacityChange(other, undefined).apply(2);
    db.close();
    db = open();
    expect(readCapacityProfile(db)).toMatchObject({ ceiling: 1 });
    expect(await send(remote, "prepare", { expected: 1 })).toBe(true);
    expect(await send(remote, "apply")).toBe(true);
    expect(readCapacityProfile(observer)).toMatchObject({ ceiling: null, producers: 0 });
    expect(readCapacityProfile(other)).toMatchObject({ ceiling: 2 });
  }, 30000);

  it("protege a posse, a revisão do acordo, a reversão e a baixa terminal", () => {
    const other = open();
    const lost = prepareCapacityChange(db, undefined);
    expect(() => prepareCapacityChange(other, undefined)).toThrow("CAPACITY_BUSY");
    expect(lost.release()).toBe(true);
    const valid = prepareCapacityChange(other, undefined);
    expect(() => {
      lost.apply(1);
    }).toThrow("CAPACITY_CHANGE_STALE");
    expect(lost.release()).toBe(false);
    valid.apply(1, ["P"]);
    const snapshot = readCapacityProfile(other);
    if (!snapshot) throw new Error("acordo ausente");
    const change = prepareCapacityChange(other, snapshot);
    for (const invalid of [null, 0, NaN, 1.2, 65, "1"]) {
      expect(() => {
        change.apply(invalid);
      }).toThrow("CAPACITY_LIMIT_INVALID");
    }
    expect(() => {
      other.transaction(() => {
        change.apply(2);
      })();
    }).toThrow("CAPACITY_TRANSACTION");
    other.exec(`CREATE TEMP TRIGGER falha AFTER UPDATE OF ceiling ON capacity_profile
      BEGIN SELECT RAISE(ABORT,'reverter'); END`);
    const before = state();
    expect(() => {
      change.apply(2);
    }).toThrow("reverter");
    expect(state()).toEqual(before);
    other.exec("DROP TRIGGER falha");
    change.apply(1, ["Q"]);
    expect(readCapacityProfile(db)?.revision).toBeGreaterThan(snapshot.revision);
    expect(() => prepareCapacityChange(db, snapshot)).toThrow("CAPACITY_LIMIT_CONFLICT");
    const stale = openCapacityProducer(db, 1, "A");
    expect(stale.close()).toBe(true);
    prepareCapacityChange(other, 1).apply(2);
    prepareCapacityChange(other, 2).apply(1);
    expect(() => enqueue(stale, "antiga")).toThrow("CAPACITY_PRODUCER_STALE");
    expect(stale.close()).toBe(false);
    expect(readCapacityProfile(db)?.producers).toBe(0);
  });

  it("confere o acordo e a geração de posse de novo no commit", () => {
    prepareCapacityChange(db, undefined).apply(1);
    const other = open();
    const change = prepareCapacityChange(db, 1);
    other.exec("UPDATE capacity_profile SET ceiling=2");
    expect(() => {
      change.apply(3);
    }).toThrow("CAPACITY_LIMIT_CONFLICT");
    other.exec("UPDATE capacity_profile SET ceiling=1, revision=revision+1");
    expect(() => {
      change.apply(3);
    }).toThrow("CAPACITY_LIMIT_CONFLICT");
    other.exec("UPDATE capacity_profile SET revision=revision-1");
    other.exec("UPDATE capacity_control SET fence=fence+1");
    expect(() => {
      change.apply(3);
    }).toThrow("CAPACITY_CHANGE_STALE");
    expect(change.release()).toBe(false);
    expect(readCapacityProfile(other)?.ceiling).toBe(1);
  });

  it("revalida o produtor desligado até a baixa e recusa reutilização após nova ativação", () => {
    const writer = open();
    const off = openCapacityProducer(db, undefined, "raiz");
    const change = prepareCapacityChange(writer, null);
    expect(() => {
      off.assertCurrent();
    }).not.toThrow();
    expect(() => {
      change.apply(1);
    }).toThrow("CAPACITY_BUSY");
    expect(off.close()).toBe(true);
    change.apply(1);
    expect(() => {
      off.assertCurrent();
    }).toThrow("CAPACITY_PRODUCER_STALE");
    const on = openCapacityProducer(db, 1, "raiz");
    expect(on.origin).toBe(off.origin);
    expect(() => {
      on.assertCurrent();
    }).not.toThrow();
    writer.exec("UPDATE capacity_profile SET revision=revision+1");
    expect(() => {
      on.assertCurrent();
    }).toThrow("CAPACITY_LIMIT_CONFLICT");
    expect(() => enqueue(on, "obsoleta")).toThrow("CAPACITY_LIMIT_CONFLICT");
  });

  it("não admite uma decisão preparada sem acordo se outra conexão registrou um produtor", () => {
    const change = prepareCapacityChange(db, undefined);
    const off = new CapacityRepository(open(), undefined);
    expect(off.close()).toBe(true);
    expect(() => {
      change.apply(1);
    }).toThrow("CAPACITY_LIMIT_CONFLICT");
    expect(change.release()).toBe(true);
    expect(readCapacityProfile(db)).toMatchObject({ ceiling: null, revision: 0 });
  });

  it("retém o produtor legado vivo mesmo sem teto e veda prioridade avulsa no acordo gerenciado", () => {
    const disabled = new CapacityRepository(open(), undefined);
    const change = prepareCapacityChange(db, null);
    expect(() => {
      change.apply(1);
    }).toThrow("CAPACITY_BUSY");
    expect(disabled.close()).toBe(true);
    change.apply(1);
    const legacy = new CapacityRepository(open(), 1, { priorityOrigins: () => ["fraude"] });
    expect(() => legacy.enqueue({ id: "a", origin: "fraude", kind: "tool" })).toThrow(
      "CAPACITY_ORIGIN_REQUIRED",
    );
    expect(legacy.recovery()).toEqual([]);
    const next = prepareCapacityChange(db, 1);
    expect(() => {
      next.apply(undefined);
    }).toThrow("CAPACITY_BUSY");
    expect(legacy.close()).toBe(true);
    next.apply(undefined);
    expect(() => legacy.recovery()).toThrow("CAPACITY_PRODUCER_STALE");
  });

  it("serializa entrada e mudança em duas instâncias liberadas pela mesma barreira", async () => {
    prepareCapacityChange(db, undefined).apply(undefined);
    const [host, producer] = await Promise.all([worker(), worker()]);
    for (let i = 0; i < 8; i++) {
      expect(await send(host, "prepare", { expected: null })).toBe(true);
      const barrier = "largada-" + String(i);
      expect(
        await Promise.all([
          send(host, "apply", { configured: 1, barrier }),
          send(producer, "open", { barrier }),
        ]),
      ).toEqual(["aguardando", "aguardando"]);
      const results = Promise.all([receive(host), receive(producer)]);
      writeFileSync(join(home, barrier), "");
      const [changed, entered] = await results;
      if (changed === true) {
        expect(entered).toBe("CAPACITY_LIMIT_CONFLICT");
        expect(readCapacityProfile(db)).toMatchObject({ ceiling: 1, producers: 0 });
      } else {
        expect(changed).toBe("CAPACITY_BUSY");
        expect(entered).toMatch(/^[a-f0-9]{64}$/u);
        expect(readCapacityProfile(db)).toMatchObject({ ceiling: null, producers: 1 });
        expect(await send(producer, "close")).toBe(true);
        expect(await send(host, "apply", { configured: 1 })).toBe(true);
      }
      prepareCapacityChange(db, 1).apply(undefined);
    }
  }, 30000);

  it("exige ausência comprovada do PID e recupera posse de mudança após queda", async () => {
    const child = await worker();
    expect(await send(child, "prepare")).toBe(true);
    expect(() => prepareCapacityChange(db, undefined)).toThrow("CAPACITY_BUSY");
    await kill(child);
    prepareCapacityChange(db, undefined).apply(1);
    const producer = await worker();
    expect(await send(producer, "open", { configured: 1 })).toMatch(/^[a-f0-9]{64}$/u);
    const change = prepareCapacityChange(db, 1);
    expect(() => {
      change.apply(2);
    }).toThrow("CAPACITY_BUSY");
    await kill(producer);
    const denied = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("sem permissão"), { code: "EPERM" });
    });
    expect(() => {
      change.apply(2);
    }).toThrow("CAPACITY_BUSY");
    denied.mockRestore();
    expect(readCapacityProfile(db)?.producers).toBe(1);
    change.apply(2);
    expect(readCapacityProfile(db)).toMatchObject({ ceiling: 2, producers: 0 });
  }, 30000);

  it.each(["queued", "reserved", "active", "uncertain"])(
    "não muda o acordo com uma operação %s após morte e vencimento",
    async (phase) => {
      prepareCapacityChange(db, undefined).apply(1);
      const child = await worker();
      await send(child, "open", { configured: 1 });
      expect(await send(child, "enqueue")).toBe(true);
      if (phase !== "queued") expect(await send(child, "reserve")).toBe(true);
      if (phase === "active" || phase === "uncertain")
        expect(await send(child, "start")).toBe(true);
      if (phase === "uncertain") expect(await send(child, "uncertain")).toBe(true);
      await kill(child);
      const change = prepareCapacityChange(db, 1);
      const before = state();
      expect(() => {
        change.apply(undefined);
      }).toThrow("CAPACITY_BUSY");
      expect(readCapacityProfile(reader())).toMatchObject({ [phase]: 1 });
      expect(state()).toEqual(before);
      const operator = new CapacityRepository(open(), 1);
      const [ref] = operator.recovery();
      if (!ref) throw new Error("inscrição ausente");
      const external = phase === "active" || phase === "uncertain";
      expect(operator.recover(ref)).toBe(!external);
      expect(operator.close()).toBe(true);
      if (external)
        expect(() => {
          change.apply(undefined);
        }).toThrow("CAPACITY_BUSY");
      else change.apply(undefined);
    },
    30000,
  );
});

describe("leitura passiva e origem atestada pelo host", () => {
  it("permite a mesma ordem com e sem leitura em outra conexão durante a fila", async () => {
    const remote = await worker();
    for (const observe of [false, true]) {
      prepareCapacityChange(db, observe ? 1 : undefined).apply(1, ["P"]);
      const producer = (id: string) => openCapacityProducer(db, 1, id, { now: () => 1 });
      const normal = producer("A");
      const another = producer("B");
      const priority = producer("P");
      const origin = await send(remote, "open", { configured: 1, root: "P" });
      expect(origin).toBe(priority.origin);
      expect(origin).not.toBe(another.origin);
      expect(priority.close()).toBe(true);
      const a = enqueue(normal, "a");
      const a2 = enqueue(normal, "a2");
      const b = enqueue(another, "b");
      expect(() =>
        normal.repo.enqueue({ id: "fraude", origin: priority.origin, kind: "tool" }),
      ).toThrow("CAPACITY_ORIGIN_CONFLICT");
      expect(await send(remote, "enqueue")).toBe(true);
      expect(() => normal.close()).toThrow("CAPACITY_BUSY");
      const observer = reader();
      async function inspect(queue: number, reserved = 0) {
        if (!observe) return;
        const before = state();
        const snapshot = readCapacityProfile(observer);
        expect(snapshot).toMatchObject({ queued: queue, reserved, active: 0, uncertain: 0 });
        expect(await send(remote, "read")).toEqual(snapshot);
        expect(state()).toEqual(before);
      }
      await inspect(4);
      expect(normal.repo.reserve(a)).toBe(false);
      expect(await send(remote, "reserve")).toBe(true);
      await inspect(3, 1);
      expect(await send(remote, "cancel")).toBe(true);
      expect(another.repo.reserve(b)).toBe(false);
      expect(normal.repo.reserve(a)).toBe(true);
      expect(normal.repo.cancel(a)).toBe(true);
      await inspect(2);
      expect(normal.repo.reserve(a2)).toBe(false);
      expect(another.repo.reserve(b)).toBe(true);
      expect(another.repo.cancel(b)).toBe(true);
      expect(normal.repo.reserve(a2)).toBe(true);
      expect(normal.repo.cancel(a2)).toBe(true);
      expect(normal.close() && another.close()).toBe(true);
      expect(await send(remote, "close")).toBe(true);
      await inspect(0);
    }
  }, 30000);

  it("lê o último commit durante escrita concorrente e falha sem simular ausência", () => {
    const observer = reader();
    const change = prepareCapacityChange(db, undefined);
    change.apply(2);
    const producer = openCapacityProducer(db, 2, "sessao");
    const a = enqueue(producer, "a");
    const b = enqueue(producer, "b");
    for (const ticket of [a, b]) {
      expect(producer.repo.reserve(ticket) && producer.repo.start(ticket)).toBe(true);
    }
    expect(producer.repo.uncertain(a)).toBe(true);
    const before = state();
    db.exec("BEGIN IMMEDIATE; DELETE FROM capacity_operations");
    expect(readCapacityProfile(observer)).toMatchObject({ active: 1, uncertain: 1 });
    db.exec("ROLLBACK");
    expect(state()).toEqual(before);
    db.exec("UPDATE capacity_profile SET normal='dadoBruto'");
    expect(() => readCapacityProfile(observer)).toThrow(/^CAPACITY_STATE_INVALID$/u);
    db.exec("UPDATE capacity_profile SET normal='',generation=0");
    expect(() => readCapacityProfile(observer)).toThrow(/^CAPACITY_STATE_INVALID$/u);
    db.exec("DELETE FROM capacity_profile");
    expect(() => readCapacityProfile(observer)).toThrow(/^CAPACITY_STATE_INVALID$/u);
    observer.close();
    expect(() => readCapacityProfile(observer)).toThrow(/^CAPACITY_UNAVAILABLE$/u);
    const empty = new Database(":memory:");
    connections.push(empty);
    expect(() => readCapacityProfile(empty)).toThrow(/^CAPACITY_UNAVAILABLE$/u);
  });

  it.each([
    "UPDATE capacity_operations SET receipt_hash=replace(hex(zeroblob(32)), '0','z')",
    "UPDATE capacity_operations SET holder='dadoBruto'",
    "UPDATE capacity_operations SET owner_pid=NULL",
    "UPDATE capacity_control SET holder=printf('%036d',1),owner_pid=1",
    "UPDATE capacity_profile SET priority_origins=hex(zeroblob(500000))",
  ])("recusa dados inválidos sem vazar conteúdo, caso %s", (tamper) => {
    prepareCapacityChange(db, undefined).apply(1);
    const p = openCapacityProducer(db, 1, "A");
    const ticket = enqueue(p, "a");
    expect(p.repo.reserve(ticket) && p.repo.start(ticket)).toBe(true);
    const observer = reader();
    db.exec(tamper);
    expect(() => readCapacityProfile(observer)).toThrow(/^CAPACITY_STATE_INVALID$/u);
  });

  it("preserva o acordo anterior à migração e condiciona a adesão do host à transição", () => {
    const old = new CapacityRepository(db, 1);
    const ticket = old.enqueue({ id: "a", kind: "tool", origin: "A" });
    expect(old.reserve(ticket)).toBe(true);
    db.exec(
      "DROP TABLE capacity_control; DROP TABLE capacity_producers; ALTER TABLE capacity_profile DROP COLUMN revision; ALTER TABLE capacity_profile DROP COLUMN priority_origins",
    );
    db.close();
    db = open();
    expect(readCapacityProfile(reader())).toMatchObject({
      ceiling: 1,
      revision: 0,
      reserved: 1,
      producers: 0,
    });
    expect(() => openCapacityProducer(db, 1, "A")).toThrow("CAPACITY_LIMIT_CONFLICT");
    const change = prepareCapacityChange(db, 1);
    expect(() => {
      change.apply(2);
    }).toThrow("CAPACITY_BUSY");
    expect(change.release()).toBe(true);
  });

  it("não expõe sentinelas nem aceita prioridades, origens ou listas sem limite", () => {
    const root = "sentinelaSessao";
    const priority = "sentinelaPrioridade";
    const change = prepareCapacityChange(db, undefined);
    for (const invalid of [
      [priority, priority],
      ["x".repeat(129)],
      Array<string>(1025).fill("x"),
    ]) {
      expect(() => {
        change.apply(2, invalid);
      }).toThrow(/^CAPACITY_STATE_INVALID$/u);
    }
    change.apply(2, [priority]);
    expect(() => openCapacityProducer(db, 2, "x".repeat(129))).toThrow(/^CAPACITY_STATE_INVALID$/u);
    const other = open("outro");
    prepareCapacityChange(other, undefined).apply(2);
    const options = { ttlMs: 5000, priorityOrigins: () => [root], priority: true };
    const producer = openCapacityProducer(db, 2, root, options);
    expect(producer.origin).not.toBe(openCapacityProducer(other, 2, root).origin);
    const action = enqueue(producer, "sentinelaAcao");
    const observer = reader();
    const before = state();
    const start = performance.now();
    for (let i = 0; i < 256; i++) readCapacityProfile(observer);
    const elapsedMs = performance.now() - start;
    expect(state()).toEqual(before);
    const result = JSON.stringify(readCapacityProfile(observer));
    expect(result.length).toBeLessThan(256);
    expect(result).not.toContain(producer.origin);
    expect(result).not.toContain(action.tag);
    db.pragma("wal_checkpoint(TRUNCATE)");
    const disk = readFileSync(db.name).toString("utf8");
    for (const sentinel of [root, priority, action.id]) {
      expect(result).not.toContain(sentinel);
      expect(disk).not.toContain(sentinel);
    }
    console.info({ reads: 256, elapsedMs, bytes: result.length });
  });

  it("limita os produtores vivos e reutiliza o espaço de quem fechou", () => {
    const first = new CapacityRepository(db, undefined);
    for (let i = 1; i < 1024; i++) new CapacityRepository(db, undefined);
    expect(() => new CapacityRepository(db, undefined)).toThrow("CAPACITY_PRODUCERS_FULL");
    expect(readCapacityProfile(db)?.producers).toBe(1024);
    expect(first.close()).toBe(true);
    expect(new CapacityRepository(db, undefined).close()).toBe(true);
    expect(readCapacityProfile(db)?.producers).toBe(1023);
  }, 30000);
});

describe("integridade da política e das evidências no retrato", () => {
  const roots = Array.from({ length: 1024 }, (_, i) => "P-" + String(i));

  it("rejeita uma lista que cresceria para 1.025 sem executar o getter ou consumir a posse", () => {
    const change = prepareCapacityChange(db, undefined);
    const growing = ["inicial"];
    const getter = vi.fn(() => {
      growing.push(...roots);
      return "inicial";
    });
    Object.defineProperty(growing, "0", { get: getter });
    const before = state();
    expect(() => {
      change.apply(1, growing);
    }).toThrow(/^CAPACITY_STATE_INVALID$/u);
    expect(getter).not.toHaveBeenCalled();
    expect(state()).toEqual(before);
    expect(readCapacityProfile(reader())).toBeNull();
    expect(() => {
      change.apply(1, [...roots, "extra"]);
    }).toThrow("CAPACITY_STATE_INVALID");
    change.apply(1, Object.freeze(roots));
    expect(readCapacityProfile(reader())).toMatchObject({ ceiling: 1, revision: 1 });
    const p = openCapacityProducer(db, 1, "P-1023");
    expect(p.close()).toBe(true);
    prepareCapacityChange(db, 1).apply(undefined);
    expect(readCapacityProfile(reader())).toMatchObject({ ceiling: null, revision: 2 });
  });

  it("recusa proxy, lacuna e elemento herdado e só admite lista vazia ao desligar", () => {
    prepareCapacityChange(db, undefined).apply(2, ["P"]);
    const change = prepareCapacityChange(db, 2);
    const before = state();
    const get = vi.fn(() => 0);
    const proxy = new Proxy(["P"], { get });
    const inherited = Array<string>(1);
    Object.setPrototypeOf(inherited, ["P"]);
    for (const list of [proxy, inherited, Array<string>(1)]) {
      expect(() => {
        change.apply(1, list);
      }).toThrow("CAPACITY_STATE_INVALID");
    }
    expect(() => {
      const off = undefined;
      change.apply(off, proxy);
    }).toThrow("CAPACITY_STATE_INVALID");
    expect(() => {
      change.apply(undefined, ["P"]);
    }).toThrow("CAPACITY_STATE_INVALID");
    expect(get).not.toHaveBeenCalled();
    expect(state()).toEqual(before);
    change.apply(undefined, []);
    expect(readCapacityProfile(db)).toMatchObject({ ceiling: null });
  });

  function make(phase: string, managed: boolean) {
    const root = "raiz";
    if (managed) prepareCapacityChange(db, undefined).apply(1, [root]);
    const p = managed
      ? openCapacityProducer(db, 1, root)
      : { repo: new CapacityRepository(db, 1), origin: root };
    const t = p.repo.enqueue({ id: "a", origin: p.origin, kind: "tool" });
    if (phase !== "queued") expect(p.repo.reserve(t)).toBe(true);
    if (phase === "active" || phase === "uncertain") expect(p.repo.start(t)).toBe(true);
    if (phase === "uncertain") expect(p.repo.uncertain(t)).toBe(true);
  }

  function invalid(observer: Database.Database) {
    const before = state();
    expect(() => readCapacityProfile(observer)).toThrow(/^CAPACITY_STATE_INVALID$/u);
    expect(state()).toEqual(before);
  }

  const phases = ["queued", "reserved", "active", "uncertain"];
  it.each(phases)("recusa evidência ausente ou parcial em %s de revisão positiva", (phase) => {
    make(phase, true);
    const observer = reader();
    expect(readCapacityProfile(observer)).toMatchObject({ revision: 1, [phase]: 1 });
    for (const alteration of [
      "owner_pid=NULL,executor_scope=NULL,receipt_hash=NULL",
      "owner_pid=NULL",
      "executor_scope=NULL",
      "owner_pid=owner_pid+1",
      "tag=printf('%036d',1)",
      "holder=printf('%036d',2)",
      phase === "active" || phase === "uncertain"
        ? "receipt_hash=NULL"
        : "receipt_hash=hex(zeroblob(32))",
      phase === "uncertain" ? "uncertainty=NULL" : "uncertainty='cleanup-unconfirmed'",
    ]) {
      db.exec("CREATE TEMP TABLE saved AS SELECT * FROM capacity_operations");
      db.exec("UPDATE capacity_operations SET " + alteration);
      invalid(observer);
      db.exec(
        "DELETE FROM capacity_operations; INSERT INTO capacity_operations SELECT * FROM saved; DROP TABLE saved",
      );
    }
  });

  it.each(phases)(
    "mantém a inscrição %s da #1327 sem evidência moderna na revisão zero",
    (phase) => {
      make(phase, false);
      db.exec("DROP TABLE capacity_control; DROP TABLE capacity_producers");
      for (const field of [
        "owner_pid",
        "executor_scope",
        "receipt_hash",
        "renewals",
        "uncertainty",
      ]) {
        db.exec("ALTER TABLE capacity_operations DROP COLUMN " + field);
      }
      db.exec(
        "ALTER TABLE capacity_profile DROP COLUMN revision; ALTER TABLE capacity_profile DROP COLUMN priority_origins",
      );
      db.close();
      db = open();
      const before = state();
      expect(readCapacityProfile(reader())).toMatchObject({ revision: 0, [phase]: 1 });
      expect(state()).toEqual(before);
      db.exec("UPDATE capacity_operations SET owner_pid=1");
      invalid(reader());
    },
  );

  it.each([
    "DELETE FROM capacity_control",
    "UPDATE capacity_control SET fence=0",
    "UPDATE capacity_control SET holder=salt,owner_pid=1",
    "UPDATE capacity_control SET holder='invalido',owner_pid=NULL",
    "UPDATE capacity_control SET singleton=2",
    "UPDATE capacity_profile SET priority_origins=''",
    "UPDATE capacity_profile SET normal=priority,priority=''",
  ])("rejeita controle ou rotação incoerente sem alterar o registro em %s", (sql) => {
    make("queued", true);
    db.pragma("ignore_check_constraints=ON");
    db.exec(sql);
    invalid(reader());
  });
});

describe("registros únicos e contador de posse do perfil", () => {
  it.each([
    "UPDATE capacity_control SET fence=0",
    "INSERT INTO capacity_control(singleton,salt) SELECT 2,salt FROM capacity_control",
    "INSERT INTO capacity_profile(singleton) VALUES (2)",
  ])("não prepara uma troca sobre controle inválido em %s", (sql) => {
    prepareCapacityChange(db, undefined).apply(1);
    db.pragma("ignore_check_constraints=ON");
    db.exec(sql);
    const before = state();
    expect(() => prepareCapacityChange(db, 1)).toThrow("CAPACITY_STATE_INVALID");
    expect(() => openCapacityProducer(db, 1, "A")).toThrow("CAPACITY_STATE_INVALID");
    expect(() => readCapacityProfile(reader())).toThrow("CAPACITY_STATE_INVALID");
    expect(state()).toEqual(before);
  });

  it("não recria controle ausente com produtores ainda registrados em revisão zero", () => {
    openCapacityProducer(db, undefined, "A");
    db.exec("DELETE FROM capacity_control");
    const before = state();
    expect(() => openCapacityProducer(db, undefined, "B")).toThrow("CAPACITY_STATE_INVALID");
    expect(() => prepareCapacityChange(db, null)).toThrow("CAPACITY_STATE_INVALID");
    expect(() => readCapacityProfile(reader())).toThrow("CAPACITY_STATE_INVALID");
    expect(state()).toEqual(before);
  });
});
