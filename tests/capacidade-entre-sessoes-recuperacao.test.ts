import { execFileSync, fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { waitForCapacity } from "../src/orchestration/capacity-wait.js";
import type { CapacityReceipt, CapacityRecovery } from "../src/state/capacity-recovery.js";
import { CapacityRepository, type CapacityTicket } from "../src/state/capacity-repository.js";
import { openStateForEnvironment, type StateConnection } from "../src/state/connection.js";

let home: string;
let conn: StateConnection;
let repo: CapacityRepository;
const children: ChildProcess[] = [];
const file = (name: string) => join(home, name);
const now = () => Number(readFileSync(file("clock"), "utf8"));
const at = (ms: number) => {
  writeFileSync(file("clock"), String(ms));
};
const events = () => readFileSync(file("events"), "utf8").trim().split("\n").filter(Boolean);
const action = (id: string) => ({ id, origin: id, kind: "tool" as const });
const open = () => openStateForEnvironment({ LOHRA_HOME: home, LOHRA_SQLITE_BUSY_TIMEOUT_MS: "0" });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lohra-recuperacao-"));
  writeFileSync(file("events"), "");
  at(100);
  conn = open();
  repo = new CapacityRepository(conn.database, 1, { now, ttlMs: 40 });
});

async function until(check: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await pause(10);
  }
  throw new Error("testemunha ausente");
}

async function kill(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, "exit", { signal: AbortSignal.timeout(5000) });
  child.kill("SIGKILL");
  expect(await exit).toEqual([null, "SIGKILL"]);
}

afterEach(async () => {
  vi.restoreAllMocks();
  writeFileSync(file("finish"), "");
  await Promise.all(children.splice(0).map(kill));
  if (existsSync(file("ready"))) await until(() => existsSync(file("receipt")));
  if (conn.database.open) conn.close();
  rmSync(home, { recursive: true, force: true });
});

function receive(child: ChildProcess): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      finish(null, new Error("IPC sem retorno"));
    }, 5000);
    const exit = () => {
      finish(null, new Error("processo encerrado"));
    };
    const message = (value: unknown) => {
      finish(value);
    };
    function finish(value: unknown, error?: Error) {
      clearTimeout(timer);
      child.off("message", message);
      child.off("exit", exit);
      if (error) reject(error);
      else resolve(value);
    }
    child.once("message", message);
    child.once("exit", exit);
  });
}

async function spawn(mode: string, generation = 1) {
  const child = fork("tests/fixtures/capacidade-entre-sessoes/recuperacao.mjs", [home, mode], {
    execArgv: ["--import", "tsx"],
  });
  children.push(child);
  const ready = await receive(child);
  if (mode === "observer") expect(ready).toBe("ready");
  else expect(ready).toMatchObject({ id: "a", generation });
  return child;
}

function send(child: ChildProcess, command: string | CapacityReceipt) {
  const reply = receive(child);
  child.send(command);
  return reply;
}

function find(generation = 1): CapacityRecovery {
  const ref = repo.recovery().find((row) => row.generation === generation);
  if (!ref) throw new Error("geração ausente");
  return ref;
}

function run(ticket: CapacityTicket) {
  if (!(repo.reserve(ticket) && repo.start(ticket))) return false;
  appendFileSync(file("events"), "second\n");
  expect(repo.complete(ticket)).toBe(true);
  return true;
}

describe("posse de uma vaga sob sinais reais", () => {
  it.each(["reserved", "process"])(
    "SIGSTOP além do prazo em %s impede outra sessão até SIGCONT e baixa confirmada",
    async (mode) => {
      const child = await spawn(mode);
      expect(child.kill("SIGSTOP")).toBe(true);
      await until(() =>
        execFileSync("ps", ["-p", String(child.pid), "-o", "stat="], {
          encoding: "utf8",
          timeout: 1000,
        }).includes("T"),
      );
      await pause(60);
      at(200);
      const b = repo.enqueue(action("b"));
      const ref = find();
      expect(ref).toMatchObject({
        pid: child.pid,
        reason: "owner-visible",
        phase: mode === "process" ? "uncertain" : "reserved",
      });
      expect(repo.recover(ref)).toBe(false);
      expect(run(b)).toBe(false);
      const before = mode === "process" ? ["process-start"] : [];
      expect(events()).toEqual(before);
      child.kill("SIGCONT");
      expect(await send(child, "renew")).toBe(false);
      expect(await send(child, "start")).toBe(false);
      expect(await send(child, mode === "process" ? "complete" : "cancel")).toBe(true);
      expect(run(b)).toBe(true);
      expect(events()).toEqual(
        mode === "process" ? ["process-start", "process-end", "second"] : ["second"],
      );
    },
    20000,
  );

  it.each(["queued", "reserved", "process"])(
    "recupera %s após morte, inclusive antes do prazo, e recusa sinais da geração anterior",
    async (mode) => {
      const child = await spawn(mode);
      const b = repo.enqueue(action("b"));
      const ref = find();
      expect(repo.recover(ref)).toBe(false);
      expect(run(b)).toBe(false);
      await kill(child);
      expect(find()).toMatchObject({ reason: "owner-gone", next: "recover" });
      for (const invalid of [
        { owner: "outro" },
        { tag: "outra" },
        { pid: process.pid },
        { generation: 2 },
        { scope: "external" },
      ] as const)
        expect(repo.recover({ ...ref, ...invalid })).toBe(false);
      expect(repo.recover(ref)).toBe(true);
      expect(run(b)).toBe(true);
      const current = repo.enqueue(action("a"));
      expect(repo.reserve(current)).toBe(true);
      expect(repo.recover(ref)).toBe(false);
      expect(repo.status(current)).toBe("reserved");
      expect(events()).toEqual(mode === "process" ? ["process-start", "second"] : ["second"]);
    },
    20000,
  );

  it("preserva executor sobrevivente ao SIGKILL, exige recibo real e serializa duas recuperações", async () => {
    const child = await spawn("external");
    const ref = find();
    expect(Number(readFileSync(file("ready")))).not.toBe(child.pid);
    await kill(child);
    at(200);
    const b = repo.enqueue(action("b"));
    const pending = find();
    expect(pending).toMatchObject({
      phase: "uncertain",
      scope: "external",
      reason: "receipt-required",
      next: "verify-executor",
    });
    expect(repo.recover(pending)).toBe(false);
    expect(repo.recover(pending, { ...pending, secret: pending.owner })).toBe(false);
    expect(repo.recover({ ...pending, scope: "process" })).toBe(false);
    expect(run(b)).toBe(false);
    expect(events()).toEqual(["external-start"]);
    expect(existsSync(file("receipt"))).toBe(false);
    const observers = await Promise.all([spawn("observer"), spawn("observer")]);
    writeFileSync(file("finish"), "");
    await until(() => existsSync(file("receipt")));
    const receipt = JSON.parse(readFileSync(file("receipt"), "utf8")) as CapacityReceipt;
    expect(events()).toEqual(["external-start", "external-end"]);
    expect(JSON.stringify(ref)).not.toContain(receipt.secret);
    expect(repo.recover(pending, { ...receipt, tag: "stale" })).toBe(false);
    expect(repo.recover(pending, { ...receipt, generation: 2 })).toBe(false);
    expect(run(b)).toBe(false);
    conn.database.exec(
      "CREATE TEMP TRIGGER failure AFTER DELETE ON capacity_operations BEGIN SELECT RAISE(ABORT, 'stop'); END",
    );
    expect(() => repo.recover(pending, receipt)).toThrow("stop");
    conn.database.exec("DROP TRIGGER failure");
    expect(find().phase).toBe("uncertain");
    expect(run(b)).toBe(false);
    const results = Promise.all(observers.map((other) => send(other, receipt)));
    writeFileSync(file("race"), "");
    expect((await results).sort()).toEqual([false, true]);
    expect(repo.recover(pending, receipt)).toBe(false);
    expect(run(b)).toBe(true);
    expect(events()).toEqual(["external-start", "external-end", "second"]);
  }, 30000);
});

describe("incerteza, confirmação e orçamento", () => {
  it("distingue PID reaproveitado e EPERM de ausência e não repete uma confirmação antiga", async () => {
    const previous = repo.enqueue(action("a"));
    expect(repo.reserve(previous)).toBe(true);
    const receipt = repo.begin(previous);
    if (!receipt) throw new Error("sem recibo");
    expect(repo.begin(previous)).toBeNull();
    expect(repo.uncertain(previous)).toBe(true);
    expect(find().cause).toBe("cleanup-unconfirmed");
    expect(repo.recover(find(), receipt)).toBe(false);
    conn.database.pragma("wal_checkpoint(TRUNCATE)");
    expect(readFileSync(conn.database.name).includes(receipt.secret)).toBe(false);
    expect(repo.complete(previous)).toBe(true);
    const child = await spawn("external", 2);
    await kill(child);
    const ref = find(2);
    const probe = vi.spyOn(process, "kill");
    probe.mockReturnValue(true);
    expect(find(2).reason).toBe("owner-visible");
    expect(repo.recover(ref)).toBe(false);
    probe.mockImplementation(() => {
      throw Object.assign(new Error("privado"), { code: "EPERM" });
    });
    expect(find(2)).toMatchObject({ reason: "owner-unverified", next: "retry-probe" });
    expect(probe).toHaveBeenCalledWith(child.pid, 0);
    expect(repo.recover(ref)).toBe(false);
    probe.mockRestore();
    expect(repo.recover(ref, { ...receipt, tag: ref.tag, generation: 2 })).toBe(false);
    expect(repo.complete(previous)).toBe(false);
    expect(find(2).phase).toBe("uncertain");
    writeFileSync(file("finish"), "");
    await until(() => existsSync(file("receipt")));
    const latest = JSON.parse(readFileSync(file("receipt"), "utf8")) as CapacityReceipt;
    expect(repo.recover(ref, latest)).toBe(true);
  }, 20000);

  it.each([false, true])(
    "retém a dúvida de limpeza mesmo se o titular local morrer, vencida=%s",
    async (expired) => {
      const owner = await spawn("process");
      if (expired) at(200);
      expect(await send(owner, "uncertain")).toBe(true);
      await kill(owner);
      const ref = find();
      expect(ref).toMatchObject({
        phase: "uncertain",
        cause: "cleanup-unconfirmed",
        reason: "receipt-required",
      });
      expect(repo.recover(ref)).toBe(false);
      expect(run(repo.enqueue(action("b")))).toBe(false);
      expect(events()).toEqual(["process-start"]);
    },
    20000,
  );

  it("não aceita como externa uma inscrição local reenviada sem escopo", () => {
    const local = repo.enqueue(action("a"), "process");
    expect(repo.enqueue(local)).toEqual(local);
    expect(repo.enqueue(action("a"), "process")).toEqual(local);
    expect(() => repo.enqueue(action("a"))).toThrow("CAPACITY_CONFLICT");
    expect(() => repo.enqueue(local, "external")).toThrow("CAPACITY_CONFLICT");
  });

  it("mantém uma ação anterior à migração sem inferir PID ou escopo", () => {
    const t = repo.enqueue(action("a"));
    expect(repo.reserve(t) && repo.start(t)).toBe(true);
    for (const field of [
      "owner_pid",
      "executor_scope",
      "receipt_hash",
      "uncertainty",
      "renewals",
    ]) {
      conn.database.exec("ALTER TABLE capacity_operations DROP COLUMN " + field);
    }
    conn.close();
    conn = open();
    repo = new CapacityRepository(conn.database, 1, { now });
    const ref = find();
    expect(ref).toMatchObject({ scope: null, pid: null, reason: "legacy" });
    expect(repo.recover(ref)).toBe(false);
    expect(run(repo.enqueue(action("b")))).toBe(false);
  });

  it("recusa reclassificação e HTTP local, exige confirmação no modo externo padrão", () => {
    expect(() => repo.enqueue({ ...action("a"), kind: "http" }, "process")).toThrow(
      "CAPACITY_SCOPE_INVALID",
    );
    const t = repo.enqueue(action("a"));
    expect(() => repo.enqueue(action("a"), "process")).toThrow("CAPACITY_CONFLICT");
    expect(repo.reserve(t)).toBe(true);
    const receipt = repo.begin(t);
    if (!receipt) throw new Error("sem recibo");
    expect(find().scope).toBe("external");
    expect(repo.recover(find(), receipt)).toBe(false);
    expect(repo.complete(t)).toBe(true);
  });

  it("recusa ativação após rollback, falha de renovação ou indisponibilidade do banco", () => {
    const t = repo.enqueue(action("a"));
    expect(repo.reserve(t)).toBe(true);
    const db = conn.database;
    db.exec(
      "CREATE TEMP TRIGGER falha AFTER UPDATE ON capacity_profile BEGIN SELECT RAISE(ABORT,'falha'); END",
    );
    expect(() => repo.begin(t)).toThrow("falha");
    db.exec("DROP TRIGGER falha");
    expect(repo.status(t)).toBe("reserved");
    db.pragma("query_only=ON");
    expect(() => repo.renew(t)).toThrow(/readonly/u);
    db.pragma("query_only=OFF");
    expect(repo.begin(t)).toBeNull();
    expect(repo.start(t)).toBe(false);
    expect(repo.cancel(t)).toBe(true);
    expect(events()).toHaveLength(0);
  });

  it("bloqueia o início ao regredir o relógio na renovação, mesmo depois de ele voltar", () => {
    const t = repo.enqueue(action("a"));
    expect(repo.reserve(t)).toBe(true);
    at(99);
    expect(repo.renew(t)).toBe(false);
    at(101);
    expect(repo.start(t)).toBe(false);
    expect(repo.cancel(t)).toBe(true);
  });

  it("esgota renovações, mantém a baixa possível e não reinicia o orçamento", () => {
    const t = repo.enqueue(action("a"));
    expect(repo.reserve(t)).toBe(true);
    for (let i = 0; i < 120; i++) expect(repo.renew(t)).toBe(true);
    expect(repo.renew(repo.enqueue(t))).toBe(false);
    expect(repo.start(t)).toBe(false);
    expect(repo.cancel(t)).toBe(true);
  });

  it("recusa espera inválida, preserva erro de limpeza e falha sem abrir nova tentativa", async () => {
    for (const attempts of [0, 121, 1.5, Infinity]) {
      const t = repo.enqueue(action("a"));
      await expect(waitForCapacity(repo, t, { attempts, intervalMs: 1 })).rejects.toThrow(
        "CAPACITY_WAIT_INVALID",
      );
      expect(repo.status(t)).toBeNull();
    }
    const closed = repo.enqueue(action("a"));
    conn.close();
    await expect(waitForCapacity(repo, closed, { attempts: 3, intervalMs: 1 })).rejects.toThrow(
      "CAPACITY_WAIT_CLEANUP_FAILED",
    );
    expect(events()).toHaveLength(0);
  });

  it("limita tentativas de espera e retira cancelados sem despacho posterior", async () => {
    const t = repo.enqueue(action("a"));
    const other = repo.enqueue(action("b"));
    const budget = { attempts: 3, intervalMs: 1 };
    expect(await waitForCapacity(repo, t, budget)).toBe(true);
    const reserve = vi.spyOn(repo, "reserve");
    expect(await waitForCapacity(repo, other, budget)).toBe(false);
    expect(reserve).toHaveBeenCalledTimes(3);
    expect(repo.status(other)).toBeNull();
    const last = repo.enqueue(action("c"));
    const abort = new AbortController();
    const waiting = waitForCapacity(repo, last, { ...budget, signal: abort.signal });
    abort.abort();
    expect(await waiting).toBe(false);
    expect(repo.cancel(t)).toBe(true);
    expect(repo.reserve(last)).toBe(false);
    expect(events()).toHaveLength(0);
  });
});
