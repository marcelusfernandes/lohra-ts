import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CapacityRepository, type CapacityTicket } from "../src/state/capacity-repository.js";
import { openStateForEnvironment, type StateConnection } from "../src/state/connection.js";

const connections: StateConnection[] = [];
const children: ChildProcess[] = [];
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lohra-capacidade-"));
});

afterEach(async () => {
  await Promise.all(
    children.splice(0).map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exit = receive(child, "exit");
      child.kill();
      await exit;
    }),
  );
  for (const c of connections.splice(0)) if (c.database.open) c.close();
  rmSync(home, { recursive: true, force: true });
});

function open(profile?: string) {
  const c = openStateForEnvironment({
    LOHRA_HOME: home,
    LOHRA_PROFILE: profile,
    LOHRA_SQLITE_BUSY_TIMEOUT_MS: "0",
  });
  connections.push(c);
  return c;
}

function action(id: string, origin = id) {
  return { id, origin, kind: "tool" as const };
}

function rejectAll(r: CapacityRepository, t: CapacityTicket) {
  expect(r.status(t)).toBeNull();
  for (const op of ["reserve", "start", "renew", "complete", "uncertain", "cancel"] as const) {
    expect(r[op](t)).toBe(false);
  }
}

describe("reservas SQLite por perfil", () => {
  it("acrescenta o esquema na abertura, preserva a base anterior e isola perfis", () => {
    const old = open("trabalho");
    old.database.exec(`DROP TABLE IF EXISTS capacity_operations;
      DROP TABLE IF EXISTS capacity_profile;
      INSERT INTO state_meta VALUES ('sentinela', 'preservada')`);
    old.close();
    const c = open("trabalho");
    const a = new CapacityRepository(c.database, 1);
    const request = { ...action("opaca", "sessao"), prompt: "textoBruto", key: "credencial" };
    const t = a.enqueue(request);
    expect(a.reserve(t)).toBe(true);
    expect(a.start(t)).toBe(true);
    const reopened = open("trabalho");
    const b = new CapacityRepository(reopened.database, 1);
    expect(b.reserve(b.enqueue(action("outra")))).toBe(false);
    expect(
      reopened.database.prepare("SELECT value FROM state_meta WHERE key='sentinela'").pluck().get(),
    ).toBe("preservada");
    const other = new CapacityRepository(open("outro").database, 2);
    expect(other.reserve(other.enqueue(request))).toBe(true);
    expect(other.start(t)).toBe(false);
    c.database.pragma("wal_checkpoint(TRUNCATE)");
    const disk = readFileSync(c.database.name).toString("utf8");
    for (const raw of ["opaca", "sessao", request.prompt, request.key])
      expect(disk).not.toContain(raw);
  });

  it("confere modos e tetos na abertura e de novo em cada transação", () => {
    const c = open();
    const r = new CapacityRepository(c.database, 1);
    const other = open();
    const t = r.enqueue(action("a"));
    expect(r.reserve(t)).toBe(true);
    for (const limit of [2, undefined]) {
      expect(() => new CapacityRepository(other.database, limit)).toThrow(
        "CAPACITY_LIMIT_CONFLICT",
      );
    }
    other.database.exec("UPDATE capacity_profile SET ceiling=2");
    expect(() => r.start(t)).toThrow("CAPACITY_LIMIT_CONFLICT");
    other.database.exec("UPDATE capacity_profile SET ceiling=1");
    expect(r.status(t)).toBe("reserved");
    const disabled = open("desligado");
    const d = new CapacityRepository(disabled.database, undefined);
    expect(() => d.enqueue(action("a"))).toThrow("CAPACITY_DISABLED");
    expect(() => new CapacityRepository(disabled.database, 1)).toThrow("CAPACITY_LIMIT_CONFLICT");
  });

  it("exige titular, ação e geração na fila, na reserva e na execução, inclusive após reentrada", () => {
    const r = new CapacityRepository(open().database, 1);
    const other = new CapacityRepository(open().database, 1);
    const t = r.enqueue(action("x"));
    expect(r.enqueue(action("x"))).toEqual(t);
    expect(r.enqueue({ ...t })).toEqual(t);
    expect(() => r.enqueue(action("x", "y"))).toThrow("CAPACITY_CONFLICT");
    expect(() => other.enqueue(action("x"))).toThrow("CAPACITY_CONFLICT");
    const stale = () => {
      rejectAll(r, { ...t, generation: t.generation + 1 });
      rejectAll(r, { ...t, kind: "http" });
      rejectAll(r, { ...t, origin: "outra" });
      rejectAll(other, t);
    };
    stale();
    expect(r.start(t)).toBe(false);
    expect(r.complete(t)).toBe(false);
    expect(r.reserve(t)).toBe(true);
    stale();
    expect(r.complete(t)).toBe(false);
    expect(r.uncertain(t)).toBe(false);
    expect(r.start(t)).toBe(true);
    stale();
    expect(r.enqueue(t)).toEqual(t);
    expect(r.reserve(t)).toBe(false);
    expect(r.start(t)).toBe(false);
    expect(r.cancel(t)).toBe(false);
    expect(r.complete(t)).toBe(true);
    expect(() => r.enqueue(t)).toThrow("CAPACITY_CONFLICT");
    const next = r.enqueue(action("x"));
    expect(next.generation).toBeGreaterThan(t.generation);
    expect(() => r.enqueue(t)).toThrow("CAPACITY_CONFLICT");
    rejectAll(r, t);
    expect(r.reserve(next)).toBe(true);
    rejectAll(r, t);
    expect(r.start(next)).toBe(true);
    rejectAll(r, t);
    expect(r.complete(next)).toBe(true);
  });

  it("não concede antes do commit, nem com falha de escrita, bloqueio ou banco fechado", () => {
    const c = open();
    const r = new CapacityRepository(c.database, 1);
    const a = r.enqueue(action("a"));
    const b = r.enqueue(action("b"));
    const other = open();
    other.database.exec("BEGIN IMMEDIATE");
    expect(() => r.reserve(a)).toThrow(/locked/u);
    other.database.exec("ROLLBACK");
    c.database.exec(`CREATE TEMP TRIGGER falha AFTER UPDATE ON capacity_profile
      BEGIN SELECT RAISE(ABORT,'falhou'); END`);
    expect(() => r.reserve(a)).toThrow("falhou");
    c.database.exec("DROP TRIGGER falha");
    expect(r.status(a)).toBe("queued");
    expect(r.reserve(b)).toBe(false);
    expect(r.reserve(a)).toBe(true);
    expect(() => c.database.transaction(() => r.start(a))()).toThrow("CAPACITY_TRANSACTION");
    c.database.pragma("query_only=ON");
    expect(() => r.start(a)).toThrow(/readonly/u);
    c.database.pragma("query_only=OFF");
    expect(r.status(a)).toBe("reserved");
    c.close();
    expect(() => r.start(a)).toThrow();
    const next = new CapacityRepository(other.database, 1);
    expect(next.reserve(next.enqueue(action("c")))).toBe(false);
  });

  it("renova fila, reserva e execução, nunca ressuscita um prazo nem libera por relógio", () => {
    let ms = 10;
    const r = new CapacityRepository(open().database, 1, { now: () => ms, ttlMs: 5 });
    const a = r.enqueue(action("a"));
    ms = 14;
    expect(r.renew(a)).toBe(true);
    ms = 18;
    expect(r.reserve(a)).toBe(true);
    expect(r.renew(a)).toBe(true);
    ms = 22;
    expect(r.start(a)).toBe(true);
    expect(r.renew(a)).toBe(true);
    ms = 26;
    expect(r.status(a)).toBe("active");
    ms = 27;
    expect(r.renew(a)).toBe(false);
    const b = r.enqueue(action("b"));
    expect(r.status(a)).toBe("uncertain");
    expect(r.reserve(b)).toBe(false);
    ms = 12;
    expect(r.status(a)).toBe("uncertain");
    expect(r.renew(a)).toBe(false);
    ms = 29;
    expect(r.cancel(a)).toBe(false);
    expect(r.complete(a)).toBe(true);
    expect(r.reserve(b)).toBe(true);
    ms = 32;
    expect(r.start(b)).toBe(false);
    ms = 30;
    expect(r.start(b)).toBe(false);
    ms = 33;
    const c = r.enqueue(action("c"));
    expect(r.reserve(c)).toBe(false);
    expect(r.cancel(b)).toBe(true);
    expect(r.reserve(c)).toBe(true);
    expect(r.start(c)).toBe(true);
    expect(r.uncertain(c)).toBe(true);
    expect(r.renew(c)).toBe(false);
    expect(r.reserve(r.enqueue(action("d")))).toBe(false);
    expect(r.complete(c)).toBe(true);
    ms = 38;
    const e = r.enqueue(action("e"));
    expect(r.reserve(e)).toBe(true);
  });

  it("reconcilia saída e reentrada sem adiantar a vez alheia nem criar reserva fantasma", () => {
    const r = new CapacityRepository(open().database, 1);
    const a = r.enqueue(action("a"));
    const b = r.enqueue(action("b"));
    expect(r.cancel(a)).toBe(true);
    rejectAll(r, a);
    const a2 = r.enqueue(action("a"));
    for (let i = 0; i < 4; i++) expect(r.reserve(a2)).toBe(false);
    expect(r.status(b)).toBe("queued");
    expect(r.reserve(b)).toBe(true);
    expect(r.cancel(b)).toBe(true);
    expect(r.start(b)).toBe(false);
    expect(r.reserve(a2)).toBe(true);
    expect(r.start(a2)).toBe(true);
    expect(r.cancel(a2)).toBe(false);
  });

  it("recusa relógio, prazo, campos e geração inválidos sem incluir o valor bruto", () => {
    const c = open();
    for (const ttlMs of [0, -1, 0.5, Infinity]) {
      expect(() => new CapacityRepository(c.database, 1, { ttlMs })).toThrow(
        "CAPACITY_TIME_INVALID",
      );
    }
    let ms = 0;
    const r = new CapacityRepository(c.database, 1, { now: () => ms });
    for (ms of [-1, NaN, Number.MAX_SAFE_INTEGER]) {
      expect(() => r.enqueue(action("a"))).toThrow("CAPACITY_TIME_INVALID");
    }
    ms = 1;
    expect(() => r.enqueue(action("texto livre"))).toThrow(/^CAPACITY_STATE_INVALID$/u);
    expect(() => r.enqueue(action("x", "a".repeat(129)))).toThrow("CAPACITY_STATE_INVALID");
    c.database.exec("UPDATE capacity_profile SET generation=9007199254740991");
    expect(() => r.enqueue(action("a"))).toThrow("CAPACITY_GENERATION_EXHAUSTED");
  });

  it("limita a fila inteira, inclusive pedidos vencidos, e reaproveita espaço cancelado", () => {
    let ms = 0;
    const r = new CapacityRepository(open().database, 1, { now: () => ms, ttlMs: 1 });
    const a = r.enqueue(action("a"));
    ms = 1;
    for (let i = 1; i < 1024; i++) r.enqueue(action(String(i), "B"));
    expect(() => r.enqueue(action("extra"))).toThrow("CAPACITY_QUEUE_FULL");
    expect(r.renew(a)).toBe(false);
    expect(r.reserve(a)).toBe(false);
    expect(r.cancel(a)).toBe(true);
    expect(r.enqueue(action("extra")).generation).toBe(1025);
  }, 30000);

  it("mede o custo de 256 ciclos com ids novos sem histórico por operação", () => {
    const c = open();
    const r = new CapacityRepository(c.database, 1);
    const size = () => {
      c.database.pragma("wal_checkpoint(TRUNCATE)");
      return statSync(c.database.name).size;
    };
    const before = size();
    const begin = performance.now();
    for (let i = 1; i <= 256; i++) {
      const t = r.enqueue(action("op" + String(i)));
      if (!(r.reserve(t) && r.start(t) && r.complete(t))) throw new Error("ciclo recusado");
    }
    const elapsedMs = performance.now() - begin;
    const after = size();
    expect(c.database.prepare("SELECT COUNT(*) FROM capacity_operations").pluck().get()).toBe(0n);
    expect(c.database.prepare("SELECT generation FROM capacity_profile").pluck().get()).toBe(256n);
    expect(after).toBe(before);
    console.info({ cycles: 256, elapsedMs, before, after });
  });
});

async function receive(child: ChildProcess, event: "message" | "exit"): Promise<unknown> {
  const [result] = (await once(child, event, { signal: AbortSignal.timeout(10000) })) as unknown[];
  return result;
}

async function worker(limit: number) {
  const child = fork(
    "tests/fixtures/capacidade-entre-sessoes/reservas.mjs",
    [home, String(limit)],
    {
      execArgv: ["--import", "tsx"],
    },
  );
  children.push(child);
  expect(await receive(child, "message")).toBe("ready");
  return child;
}

async function send(child: ChildProcess, op: string, id: string, origin = id) {
  const reply = receive(child, op === "crash" ? "exit" : "message");
  child.send({ op, id, origin });
  return reply;
}

async function race(left: ChildProcess, a: string, right: ChildProcess, b: string, op = "try") {
  const barrier = "go-" + a;
  const pair = [left, right];
  const ready = Promise.all(pair.map((p) => receive(p, "message")));
  left.send({ op, id: a, barrier });
  right.send({ op: "try", id: b, barrier });
  expect(await ready).toEqual(["ready", "ready"]);
  const replies = Promise.all(pair.map((p) => receive(p, "message")));
  writeFileSync(join(home, barrier), "", { flag: "wx" });
  return replies;
}

function peak(ids: string[]) {
  const owners = new Set<number>();
  const events = ids.flatMap((id) =>
    ["start", "end"].map((op) => {
      const [pid, at] = JSON.parse(readFileSync(join(home, op + id), "utf8")) as [number, string];
      owners.add(pid);
      return { at: BigInt(at), delta: op === "start" ? 1 : -1 };
    }),
  );
  events.sort((x, y) => Number(x.at - y.at) || x.delta - y.delta);
  let busy = 0;
  let max = 0;
  for (const event of events) {
    busy += event.delta;
    max = Math.max(max, busy);
  }
  expect(busy).toBe(0);
  expect(owners.size).toBe(2);
  return max;
}

describe("disputa com barreira e testemunhas externas ao banco", () => {
  it.each([1, 2])(
    "mantém o teto %i em dois processos com três sessões e alterna A, B, C, A",
    async (limit) => {
      const left = await worker(limit);
      const right = await worker(limit);
      if (limit === 2) {
        expect(await send(right, "put", "base", "B")).toBe(true);
        expect(await send(right, "try", "base")).toBe(true);
      }
      expect(await send(left, "put", "a1", "A")).toBe(true);
      expect(await send(left, "put", "a2", "A")).toBe(true);
      expect(await send(right, "put", "b", "B")).toBe(true);
      expect(await send(left, "put", "c", "C")).toBe(true);
      expect(await race(left, "a1", right, "b")).toEqual([true, false]);
      expect(await send(right, "try", "b")).toBe(false);
      expect(await send(left, "end", "a1")).toBe(true);
      expect(await race(left, "a2", right, "b")).toEqual([false, true]);
      expect(await send(right, "end", "b")).toBe(true);
      expect(await send(left, "try", "a2")).toBe(false);
      expect(await send(left, "try", "c")).toBe(true);
      expect(await send(left, "end", "c")).toBe(true);
      expect(await send(left, "try", "a2")).toBe(true);
      expect(await send(left, "end", "a2")).toBe(true);
      if (limit === 2) expect(await send(right, "end", "base")).toBe(true);
      expect(peak(["a1", "b", "c", "a2", ...(limit === 2 ? ["base"] : [])])).toBe(limit);
    },
    30000,
  );

  it("protege as comuns sob chegadas prioritárias, inclusive com tentativas fora da vez", async () => {
    const left = await worker(1);
    const right = await worker(1);
    const ids = [];
    for (const id of ["A", "B", "C"]) expect(await send(left, "put", id)).toBe(true);
    for (const id of ["A", "B", "C"]) {
      for (const i of [1, 2]) {
        const p = "p" + id + String(i);
        expect(await send(right, "put", p, "P")).toBe(true);
        expect(await send(left, "try", id)).toBe(false);
        expect(await send(right, "try", p)).toBe(true);
        expect(await send(right, "end", p)).toBe(true);
        ids.push(p);
      }
      const extra = "extra" + id;
      expect(await send(right, "put", extra, "P")).toBe(true);
      expect(await race(left, id, right, extra)).toEqual([true, false]);
      expect(await send(left, "end", id)).toBe(true);
      expect(await send(right, "cancel", extra)).toBe(true);
      ids.push(id);
    }
    expect(peak(ids)).toBe(1);
  }, 30000);

  it("serializa cancelamento e admissão de outra sessão sem iniciar o pedido retirado", async () => {
    const left = await worker(1);
    const right = await worker(1);
    expect(await send(left, "put", "a")).toBe(true);
    expect(await send(right, "put", "b")).toBe(true);
    const [cancelled, started] = await race(left, "a", right, "b", "cancel");
    expect(cancelled).toBe(true);
    if (started === false) expect(await send(right, "try", "b")).toBe(true);
    else expect(started).toBe(true);
    expect(await send(left, "try", "a")).toBe(false);
    expect(await send(right, "end", "b")).toBe(true);
    expect(existsSync(join(home, "starta"))).toBe(false);
  }, 30000);

  it("perde o processo após gravar a reserva dentro da transação e reabre sem admissão parcial", async () => {
    const left = await worker(1);
    expect(await send(left, "put", "a")).toBe(true);
    const c = open();
    let ms = 1000;
    const r = new CapacityRepository(c.database, 1, { now: () => ms, ttlMs: 60000 });
    const b = r.enqueue(action("b"));
    expect(await send(left, "crash", "a")).toBe(79);
    expect(existsSync(join(home, "crasha"))).toBe(true);
    expect(existsSync(join(home, "starta"))).toBe(false);
    const reopened = open();
    expect(
      reopened.database
        .prepare("SELECT phase FROM capacity_operations ORDER BY generation")
        .pluck()
        .all(),
    ).toEqual(["queued", "queued"]);
    expect(r.reserve(b)).toBe(false);
    ms += 30000;
    expect(r.reserve(b)).toBe(true);
    expect(r.start(b)).toBe(true);
    expect(r.complete(b)).toBe(true);
  }, 30000);
});
