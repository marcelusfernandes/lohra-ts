import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readActivity } from "../src/state/activity.js";
import { openStateForEnvironment, stateDatabasePath } from "../src/state/connection.js";
import { LockRepository } from "../src/state/locks.js";
import { ActivityId, type PublicActivity } from "../src/watch/activity.js";
import { openActivityHost } from "../src/watch/host-integration.js";
import { ActivityStore } from "../src/watch/store.js";
import type { WatchLine } from "../src/watch/terminal-render.js";
import { environment, launch, waitFor } from "./fixtures/abertura-do-watch/processo.js";
import { localChats } from "./fixtures/abertura-do-watch/provedor.js";

let home: string;
const cleanup: (() => Promise<void>)[] = [];
const phases = ["assigned", "started", "completed"];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lohra-watch-partidas-"));
});

afterEach(async () => {
  try {
    for (const close of cleanup.splice(0).reverse()) await close();
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  }
});

function contention() {
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setImmediate",
      "clearImmediate",
      "setInterval",
      "clearInterval",
      "Date",
      "performance",
    ],
  });
  const env = environment(home);
  const primary = openStateForEnvironment(env);
  const other = new Database(stateDatabasePath(env), { fileMustExist: true, timeout: 0 });
  const host = openActivityHost(primary, env);
  if (!host) throw new Error("sem host de observação");
  const warnings = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  const append = vi.spyOn(ActivityStore.prototype, "append");
  const lock = () => other.exec("BEGIN IMMEDIATE");
  const unlock = () => other.exec("ROLLBACK");
  const history = () => readActivity(primary.database);
  cleanup.push(async () => {
    if (other.inTransaction) unlock();
    const closing = host.close();
    await vi.advanceTimersByTimeAsync(1_000);
    await closing;
    other.close();
    primary.close();
  });
  return { host, other, lock, unlock, history, warnings, append };
}

it.each(["partida", "fim", "depois do fim"])(
  "preserva estado, sequência e posse após disputa transitória na fase %s",
  async (stage) => {
    const { host, lock, unlock, history, warnings, append } = contention();
    if (stage === "partida") lock();

    let executed = 0;
    const run = host.run("sessao-unica", async () => {
      executed++;
      await vi.advanceTimersByTimeAsync(1);
      if (stage === "fim") lock();
      return 72;
    });
    expect(await run).toBe(72);
    expect(executed).toBe(1);

    if (stage === "depois do fim") {
      await vi.advanceTimersByTimeAsync(1);
      expect(history().events.map(({ phase }) => phase)).toEqual(phases);
      lock();
    }

    let closed = false;
    const closing = host.close().then(() => {
      closed = true;
    });
    await vi.advanceTimersByTimeAsync(24);
    expect(closed).toBe(false);
    if (stage !== "depois do fim") {
      expect(history().events.map(({ phase }) => phase)).toEqual(
        stage === "partida" ? [] : phases.slice(0, 2),
      );
      expect(append.mock.calls.length).toBeGreaterThan(1);
    }
    unlock();
    await vi.advanceTimersByTimeAsync(155);
    await closing;

    const page = history();
    expect(warnings).not.toHaveBeenCalled();
    expect(page.events.map(({ phase }) => phase)).toEqual(phases);
    expect(page.events.map(({ seq }) => seq)).toEqual([0, 1, 2]);
    expect(new Set(page.events.map(({ origin }) => origin)).size).toBe(1);
    expect(page.state).toMatchObject([{ status: "ended", event: { phase: "completed" } }]);
  },
);

it.each(["partida", "fim"])(
  "interrompe a observação com diagnóstico e preserva o erro da tarefa sob disputa persistente no %s",
  async (stage) => {
    const { host, lock, unlock, history, warnings, append } = contention();
    const firstError = new Error("falha da tarefa");
    if (stage === "partida") lock();

    let executed = 0;
    await expect(
      host.run("sessao-unica", async () => {
        executed++;
        await vi.advanceTimersByTimeAsync(1);
        if (stage === "fim") lock();
        throw firstError;
      }),
    ).rejects.toBe(firstError);

    const closing = host.close();
    await vi.advanceTimersByTimeAsync(24);
    expect(warnings).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(350);
    await closing;
    expect(append).toHaveBeenCalledTimes(stage === "partida" ? 6 : 7);
    expect(executed).toBe(1);
    expect(warnings).toHaveBeenCalledExactlyOnceWith("watch: observação indisponível (storage)");

    unlock();
    await vi.advanceTimersByTimeAsync(300);
    const page = history();
    expect(page.events.map(({ phase }) => phase)).toEqual(
      stage === "partida" ? [] : phases.slice(0, 2),
    );
    expect(page.events.map(({ seq }) => seq)).toEqual(stage === "partida" ? [] : [0, 1]);
  },
);

it.each([
  { closeBeforeUnlock: false, unlockAfterMs: 2 },
  { closeBeforeUnlock: true, unlockAfterMs: 14 },
  { closeBeforeUnlock: true, unlockAfterMs: 311 },
])(
  "dá ao desfecho um orçamento próprio durante a última espera de renovação ($closeBeforeUnlock, $unlockAfterMs ms)",
  async ({ closeBeforeUnlock, unlockAfterMs }) => {
    const { host, lock, unlock, history, warnings, append } = contention();
    const renew = vi.spyOn(ActivityStore.prototype, "heartbeat");
    const release = vi.spyOn(ActivityStore.prototype, "close");
    let finish: (value: number) => void = () => undefined;
    const result = new Promise<number>((resolve) => {
      finish = resolve;
    });
    let executions = 0;
    const job = host.run("sessao-ativa", () => {
      executions++;
      return result;
    });

    await vi.advanceTimersByTimeAsync(4_999);
    expect(history().events.map(({ phase }) => phase)).toEqual(phases.slice(0, 2));
    lock();
    await vi.advanceTimersByTimeAsync(155);
    expect(renew).toHaveBeenCalledTimes(5);

    finish(72);
    expect(await job).toBe(72);
    let closed = false;
    const closing = closeBeforeUnlock
      ? host.close().then(() => {
          closed = true;
        })
      : undefined;
    const persists = unlockAfterMs > 310;
    if (persists) {
      await vi.advanceTimersByTimeAsync(310);
      expect(closed).toBe(true);
      expect(append).toHaveBeenCalledTimes(7); // Início e seis tentativas do desfecho.
      expect(release).toHaveBeenCalledTimes(6);
      await vi.advanceTimersByTimeAsync(unlockAfterMs - 310);
    } else {
      await vi.advanceTimersByTimeAsync(unlockAfterMs);
    }
    unlock();
    await vi.advanceTimersByTimeAsync(155);
    if (!closing) expect(history().events.map(({ phase }) => phase)).toEqual(phases);
    await (closing ?? host.close());

    expect(executions).toBe(1);
    expect(renew).toHaveBeenCalledTimes(5);
    expect(history().events.map(({ phase }) => phase)).toEqual(
      persists ? phases.slice(0, 2) : phases,
    );
    expect(history().events.map(({ seq }) => seq)).toEqual(persists ? [0, 1] : [0, 1, 2]);
    if (persists) {
      expect(warnings).toHaveBeenCalledExactlyOnceWith("watch: observação indisponível (storage)");
    } else {
      expect(warnings).not.toHaveBeenCalled();
    }
  },
);

it("libera a posse com orçamento próprio quando o fechamento interrompe uma renovação", async () => {
  const { host, lock, unlock, history, warnings } = contention();
  const renew = vi.spyOn(ActivityStore.prototype, "heartbeat");
  const release = vi.spyOn(ActivityStore.prototype, "close");
  expect(await host.run("sessao-encerrada", () => Promise.resolve(72))).toBe(72);
  await vi.advanceTimersByTimeAsync(4_999);
  lock();
  await vi.advanceTimersByTimeAsync(77);
  expect(renew).toHaveBeenCalledTimes(5);

  let closed = false;
  const closing = host.close().then(() => {
    closed = true;
  });
  await vi.advanceTimersByTimeAsync(155);
  expect(closed).toBe(true);
  expect(renew).toHaveBeenCalledTimes(5);
  expect(release).toHaveBeenCalledTimes(6);
  expect(warnings).toHaveBeenCalledExactlyOnceWith("watch: observação indisponível (storage)");

  unlock();
  await closing;
  expect(history().events.map(({ phase }) => phase)).toEqual(phases);
  expect(history().state).toMatchObject([{ status: "ended", event: { phase: "completed" } }]);
});

it("mantém o limite de um lote ocupado quando chegam fatos de outra tarefa", async () => {
  const { host, lock, unlock, history, warnings, append } = contention();
  lock();
  expect(await host.run("sessao-inicial", () => Promise.resolve(72))).toBe(72);
  await vi.advanceTimersByTimeAsync(50);
  expect(append).toHaveBeenCalledTimes(4);
  expect(await host.run("sessao-nova", () => Promise.resolve(73))).toBe(73);
  await vi.advanceTimersByTimeAsync(110);

  expect(append).toHaveBeenCalledTimes(6);
  expect(warnings).toHaveBeenCalledExactlyOnceWith("watch: observação indisponível (storage)");
  unlock();
  await host.close();
  expect(history().events).toEqual([]);
});

it("recusa o lote já enfileirado se a posse mudar durante a espera", async () => {
  const { host, other, lock, history, warnings, append } = contention();
  let finish: (result: number) => void = () => undefined;
  const taskResult = new Promise<number>((resolve) => {
    finish = resolve;
  });
  const task = host.run("sessao-posse", () => taskResult);
  await vi.advanceTimersByTimeAsync(1);
  const origin = history().events[0]?.origin;
  if (!origin) throw new Error("sessão sem atividade inicial");

  lock();
  finish(72);
  expect(await task).toBe(72);
  const closing = host.close();
  await vi.advanceTimersByTimeAsync(24);
  const key = "watch:" + origin;
  other.prepare("UPDATE workflow_run_locks SET expires_at=0 WHERE run_id=?").run(key);
  const leases = new LockRepository(other);
  const nextFence = leases.acquireRunLease(key, "sucessor", Date.now() / 1000, 15);
  expect(nextFence).not.toBeNull();
  other.exec("COMMIT");
  const attempts = append.mock.calls.length;
  await vi.advanceTimersByTimeAsync(350);
  await closing;

  expect(append).toHaveBeenCalledTimes(attempts + 1);
  expect(warnings).toHaveBeenCalledExactlyOnceWith("watch: observação indisponível (ownership)");
  expect(history().events.map(({ phase }) => phase)).toEqual(["assigned", "started"]);
  expect(history().state).toMatchObject([{ status: "no_signal" }]);
  expect(leases.runFenceOf(key)).toBe(nextFence);
  expect(other.prepare("SELECT holder FROM workflow_run_locks WHERE run_id=?").get(key)).toEqual({
    holder: "sucessor",
  });
});

it("conta a fila que espera a gravação contra o limite e emite uma lacuna", async () => {
  const { host, lock, unlock, history, warnings, append } = contention();
  lock();
  expect(await host.run("primeira", () => Promise.resolve(0))).toBe(0);
  await vi.advanceTimersByTimeAsync(16);
  const later = await Promise.all(
    Array.from({ length: 21 }, (_, index) =>
      host.run("sessao-" + String(index), () => Promise.resolve(index + 1)),
    ),
  );
  expect(later).toEqual(Array.from({ length: 21 }, (_, index) => index + 1));
  const closing = host.close();
  unlock();
  await vi.advanceTimersByTimeAsync(155);
  await closing;

  const page = history();
  expect(page.events).toHaveLength(65);
  expect(page.events.map(({ seq }) => seq)).toEqual(
    Array.from({ length: 65 }, (_, index) => index),
  );
  expect(page.events.filter(({ subject }) => subject === "observation")).toMatchObject([
    { phase: "gap", reason: "capacity", seq: 64 },
  ]);
  expect(Math.max(...append.mock.calls.map(([batch]) => batch.length))).toBe(64);
  expect(warnings).toHaveBeenCalledExactlyOnceWith("watch: observação indisponível (capacity)");
});

type Monitor = ReturnType<typeof launch>;

function events(monitor: Monitor) {
  return monitor.stdout.flatMap(({ text }) => {
    const record = JSON.parse(text) as WatchLine;
    return record.type === "event" ? [record.event] : [];
  });
}

function waitForEvents(
  monitor: Monitor,
  predicate: (values: readonly PublicActivity[]) => boolean,
) {
  return waitFor(
    () => {
      const values = events(monitor);
      return predicate(values) ? values : undefined;
    },
    () => "Eventos insuficientes no Watch: " + JSON.stringify(events(monitor)) + monitor.stderr(),
  );
}

const task = (event: PublicActivity) => event.subject === "task" && event.relation === "root";

it("observa dois chats que partem juntos, com controle de provedor, sessão e perfil", async () => {
  const fake = await localChats(home, cleanup);
  const general = launch(home, ["watch", "--json"], {}, cleanup);
  const otherEnv = { ...environment(home), LOHRA_PROFILE: "isolado" };
  const isolatedState = openStateForEnvironment(otherEnv);
  const isolatedHost = openActivityHost(isolatedState, otherEnv);
  if (!isolatedHost) throw new Error("sem host no perfil isolado");
  try {
    await isolatedHost.run("outra-sessao", () => Promise.resolve(1));
    await isolatedHost.close();
  } finally {
    isolatedState.close();
  }
  const isolated = launch(home, ["watch", "--json", "--profile", "isolado"], {}, cleanup);
  const foreign = await waitForEvents(isolated, (values) =>
    values.some((event) => task(event) && event.phase === "completed"),
  );
  expect(foreign.filter(task).map(({ phase }) => phase)).toEqual(phases);
  expect(events(general)).toEqual([]);

  const first = fake.chat("PROVA_WATCH_ALFA", "conteúdo alfa");
  const second = fake.chat("PROVA_WATCH_BETA", "conteúdo beta");
  await Promise.all([first.begin(), second.begin()]);
  expect(fake.requests).toHaveLength(2);
  const deadline = performance.now() + 2_000;
  while (
    events(general).filter((event) => task(event) && event.phase === "started").length < 2 &&
    performance.now() < deadline
  ) {
    await delay(20);
  }
  const starts = events(general);
  const sample = starts.find(task)?.session;
  const selected = sample
    ? launch(home, ["watch", "--json", "--session", sample], {}, cleanup)
    : undefined;
  if (selected)
    await waitForEvents(selected, (values) =>
      values.some((event) => task(event) && event.phase === "started"),
    );

  const outcomes = await Promise.all([first.finish(), second.finish()]);
  const sessions = outcomes.map(({ exit, stdout, output }, index) => {
    expect(exit).toEqual([0, null]);
    expect(output).toContain(index === 0 ? "conteúdo alfa" : "conteúdo beta");
    const result = JSON.parse(stdout) as {
      error: unknown;
      completed: boolean;
      session_id: string;
      api_calls: number;
      tool_calls: unknown[];
      usage_total: { input_tokens: number; output_tokens: number };
    };
    expect(result).toMatchObject({
      completed: true,
      error: null,
      api_calls: 2,
      usage_total: { input_tokens: 24, output_tokens: 8 },
    });
    expect(result.tool_calls).toHaveLength(1);
    return result.session_id;
  });
  expect(fake.requests).toHaveLength(4);
  expect(new Set(sessions).size).toBe(2);

  const db = new Database(stateDatabasePath(environment(home)), { readonly: true });
  try {
    const persisted = db
      .prepare("SELECT id, api_call_count, tool_call_count FROM sessions ORDER BY id")
      .all();
    expect(persisted).toEqual(
      [...sessions].sort().map((id) => ({ id, api_call_count: 2, tool_call_count: 1 })),
    );
    const { generation } = db.prepare("SELECT generation FROM activity_clock").get() as {
      generation: string;
    };
    const identity = ActivityId.profileIds(generation);
    const expected = sessions.map((id) => ActivityId.read(identity.session(id), "session"));
    expect(new Set(starts.filter(task).map(({ session }) => session))).toEqual(new Set(expected));

    const all = await waitForEvents(
      general,
      (values) => values.filter((event) => task(event) && event.phase === "completed").length === 2,
    );
    if (!selected) throw new Error("sem sessão pública durante a execução");
    const board = await waitForEvents(selected, (values) =>
      values.some((event) => task(event) && event.phase === "completed"),
    );
    expect(board).toEqual(all.filter(({ session }) => sample === session));
    expect(new Set(all.filter(task).map(({ session }) => session))).toEqual(new Set(expected));
    for (const session of expected) {
      const facts = all.filter((event) => event.session === session);
      expect(new Set(facts.map(({ origin }) => origin)).size).toBe(1);
      expect(facts.filter(task).map(({ phase }) => phase)).toEqual(phases);
      expect(facts.map(({ seq }) => seq)).toEqual(facts.map((_, index) => index));
      const start = facts.find((event) => task(event) && event.phase === "started");
      const end = facts.find((event) => task(event) && event.phase === "completed");
      expect(
        facts.filter(({ subject, phase }) => subject === "provider" && phase === "completed"),
      ).toHaveLength(2);
      expect(
        facts.filter(({ subject, phase }) => subject === "tool" && phase === "completed"),
      ).toHaveLength(1);
      expect(end?.occurredAtMs).toBeGreaterThanOrEqual(start?.occurredAtMs ?? Infinity);
    }
    expect(new Set(all.filter(task).map(({ origin }) => origin)).size).toBe(2);
    expect(events(isolated)).toEqual(foreign);
    expect(
      foreign.every(({ session }) => typeof session === "string" && !expected.includes(session)),
    ).toBe(true);
  } finally {
    db.close();
  }
}, 22_000);
