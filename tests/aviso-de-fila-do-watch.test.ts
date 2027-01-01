import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readActivity } from "../src/state/activity.js";
import { openStateForEnvironment, stateDatabasePath } from "../src/state/connection.js";
import { ActivityId, projectActivity, type PublicActivity } from "../src/watch/activity.js";
import { readProfileActivity } from "../src/watch/reader.js";
import { ActivityStore } from "../src/watch/store.js";
import type { WatchLine } from "../src/watch/terminal-render.js";
import { ActivityWriter } from "../src/watch/writer.js";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const producerFile = fileURLToPath(
  new URL("./fixtures/aviso-de-fila-do-watch/produtor.ts", import.meta.url),
);
const loader = import.meta.resolve("tsx");
const noticeText = "Fila de observação cheia";
const waitingText = "Aguardando atividade observável.";
let home: string;
let environment: { LOHRA_HOME: string; LOHRA_PROFILE: string };
const children: (() => Promise<unknown>)[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lohra-watch-capacity-"));
  environment = { LOHRA_HOME: home, LOHRA_PROFILE: "ensaio" };
});

afterEach(async () => {
  try {
    await Promise.all(children.splice(0).map((cleanup) => cleanup()));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

function launch(args: readonly string[]) {
  const child = spawn(process.execPath, ["--import", loader, ...args], {
    env: environment,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  let stderr = "";
  let exited = false;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const end = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => {
      exited = true;
      resolve({ code, signal });
    });
  });
  children.push(async () => {
    if (!exited) child.kill("SIGKILL");
    await end;
  });
  return {
    child,
    end,
    output: () => output,
    stderr: () => stderr,
    async until(condition: () => boolean) {
      const deadline = performance.now() + 7_000;
      while (!condition() && !exited && performance.now() < deadline) await delay(20);
      expect(condition(), stderr || output.slice(-1_000)).toBe(true);
    },
  };
}

function lines(output: string): WatchLine[] {
  return output
    .split("\n")
    .slice(0, -1)
    .map((line) => JSON.parse(line) as WatchLine);
}

const eventLines = (output: string) =>
  lines(output).flatMap((line) => (line.type === "event" ? [line.event] : []));
const notices = (output: string) =>
  lines(output).filter((line) => line.type === "notice" && line.code === "gap");

function monitor(...args: string[]) {
  return launch([cli, "watch", ...args]);
}

async function finishedTasks(count: number) {
  const producer = launch([producerFile, String(count)]);
  await producer.until(() => producer.output().includes("\n"));
  expect(JSON.parse(producer.output())).toEqual({
    counts: Array.from({ length: count }, () => 1),
    results: Array.from({ length: count }, (_, index) => index),
  });
  return {
    ...producer,
    async finish() {
      producer.child.stdin.end();
      expect(await producer.end).toEqual({ code: 0, signal: null });
    },
  };
}

it.each([21, 22])(
  "acompanha %i tarefas enquanto o produtor ainda está aberto e ao reabrir",
  async (count) => {
    const json = monitor("--json");
    const text = monitor();
    await Promise.all([
      json.until(() => json.output().includes('"code":"waiting"')),
      text.until(() => text.output().includes(waitingText)),
    ]);
    const producer = await finishedTasks(count);
    const kept = Math.min(count * 3, 64);
    await json.until(() => eventLines(json.output()).length === kept);

    if (count === 22) {
      await Promise.all([
        json.until(() => notices(json.output()).length > 0),
        text.until(() => text.output().includes(noticeText)),
      ]);
      expect(producer.child.exitCode).toBeNull();
    }
    const events = eventLines(json.output());
    expect(events.map((event) => event.seq)).toEqual(Array.from({ length: kept }, (_, i) => i));
    const [first] = events;
    expect(first?.subject).toBe("task");
    expect(notices(json.output())).toEqual(
      count === 22
        ? [{ type: "notice", code: "gap", reason: "capacity", origin: first?.origin, seq: 64 }]
        : [],
    );

    await producer.finish();
    const page = readProfileActivity({ environment });
    expect(page?.events.slice(0, kept)).toEqual(events);
    expect(page?.events).toHaveLength(kept + Number(count === 22));
    const ended = page?.state.filter((row) => row.status === "ended") ?? [];
    expect(ended).toHaveLength(count === 22 ? 20 : 21);
    expect(ended.every((row) => row.event.phase === "completed")).toBe(true);
    expect(page?.state.filter((row) => row.status === "no_signal")).toHaveLength(
      count === 22 ? 2 : 0,
    );
    if (!page) throw new Error("Histórico indisponível");
    expect(readProfileActivity({ environment, cursor: page.cursor })?.events).toEqual([]);

    const reopened = monitor("--json");
    await reopened.until(() => eventLines(reopened.output()).length === kept);
    if (count === 22) await reopened.until(() => notices(reopened.output()).length > 0);
    expect(eventLines(reopened.output())).toEqual(events);
    expect(notices(reopened.output())).toEqual(notices(json.output()));

    const selected =
      count === 22 ? page.state.find((row) => row.status === "no_signal")?.event : first;
    if (typeof selected?.session !== "string") throw new Error("Sessão indisponível");
    const filtered = monitor("--json", "--session", selected.session);
    await filtered.until(() => eventLines(filtered.output()).length === (count === 22 ? 2 : 3));
    expect(eventLines(filtered.output())).toEqual(
      events.filter((event) => event.session === selected.session),
    );
    expect(notices(filtered.output())).toEqual([]);
    expect(
      readProfileActivity({ environment: { ...environment, LOHRA_PROFILE: "vazio" } }),
    ).toBeNull();

    // Deixe passar pelo menos duas consultas depois da entrega da última página.
    await delay(650);
    expect(notices(json.output())).toHaveLength(Number(count === 22));
    expect(notices(reopened.output())).toEqual(notices(json.output()));
    expect(notices(filtered.output())).toEqual([]);
    expect(text.output().split(noticeText)).toHaveLength(1 + Number(count === 22));
  },
  25_000,
);

it("registra a capacidade do produtor antes do primeiro lote, sem leitor", async () => {
  const producer = await finishedTasks(513);
  await producer.finish();
  expect(producer.stderr()).toContain("watch: observação indisponível (capacity)");
  const page = readProfileActivity({ environment });
  expect(page).toMatchObject({
    position: 1,
    gap: false,
    state: [],
    events: [{ subject: "observation", phase: "gap", reason: "capacity", seq: 0 }],
  });
  if (!page) throw new Error("Histórico indisponível");
  expect(readProfileActivity({ environment, cursor: page.cursor })?.events).toEqual([]);
}, 15_000);

function writerFixture() {
  const connection = openStateForEnvironment(environment);
  const origin = new ActivityId("origin");
  const profile = new ActivityId("profile");
  const session = new ActivityId("session");
  const fields = {
    origin,
    profile,
    session,
    relation: "root",
    turn: new ActivityId("turn"),
    task: new ActivityId("task"),
    agent: new ActivityId("agent"),
    attemptId: new ActivityId("attempt"),
    subject: "task",
    phase: "started",
  };
  const event = (seq: number, occurredAtMs: number, overrides?: object) =>
    projectActivity({ ...fields, seq, occurredAtMs, ...overrides });
  return {
    db: connection.database,
    close: () => {
      connection.close();
    },
    event,
    origin,
    profile,
    path: stateDatabasePath(environment),
  };
}

it.each(["ownership", "storage"] as const)(
  "não persiste motivo de fila se o lote aceito falha por %s",
  async (reason) => {
    const { db, close, event, profile, path } = writerFixture();
    let now = Date.now();
    const writer = new ActivityWriter(path, { profile, capacity: 1, now: () => now });
    try {
      let seq = 0;
      if (reason === "ownership") {
        expect(await writer.publish(event(seq++, now))).toBe(true);
        now += 15_000;
      } else db.exec("BEGIN IMMEDIATE");
      const pending = writer.publish(event(seq++, now));
      expect(await writer.publish(event(seq, now))).toBe(false);
      expect(await pending).toBe(false);
      if (db.inTransaction) db.exec("ROLLBACK");
      expect(writer.failure).toBe(reason);
      const page = readActivity(db, { now: () => now });
      expect(page.gap).toBe(false);
      expect(page.events.every((item) => item.subject !== "observation")).toBe(true);
      expect(page.events).toHaveLength(reason === "ownership" ? 1 : 0);
      expect(page.state.map((row) => row.status)).toEqual(
        reason === "ownership" ? ["no_signal"] : [],
      );
    } finally {
      if (db.inTransaction) db.exec("ROLLBACK");
      writer.close();
      close();
    }
  },
);

it.each(["origin", "profile", "sequence"] as const)(
  "recusa a lacuna sem confirmação de %s e conserva o lote",
  async (reason) => {
    const { db, close, event, profile, path } = writerFixture();
    const now = Date.now();
    const writer = new ActivityWriter(path, { profile, capacity: 1, now: () => now });
    try {
      const first = event(0, now);
      const pending = writer.publish(first);
      const rejected =
        reason === "sequence" ? first : event(1, now, { [reason]: new ActivityId(reason) });
      expect(await writer.publish(rejected)).toBe(false);
      expect(await pending).toBe(true);
      expect(writer.failure).toBe(reason);
      expect(readActivity(db, { now: () => now }).events).toEqual([first]);
    } finally {
      writer.close();
      close();
    }
  },
);

it("mantém o lote aceito quando apenas a gravação da lacuna é recusada", async () => {
  const { db, close, event, profile, path } = writerFixture();
  const now = Date.now();
  const writer = new ActivityWriter(path, { profile, capacity: 1, now: () => now });
  try {
    db.exec(`CREATE TRIGGER reject_observation_gap BEFORE INSERT ON activity_events
      WHEN json_extract(NEW.payload, '$.reason') = 'capacity'
      BEGIN SELECT RAISE(ABORT, 'lacuna indisponível na prova'); END`);
    const first = event(0, now);
    const pending = writer.publish(first);
    expect(await writer.publish(event(1, now))).toBe(false);
    expect(await pending).toBe(true);
    expect(writer.failure).toBe("storage");
    expect(readActivity(db, { now: () => now }).events).toEqual([first]);
  } finally {
    writer.close();
    close();
  }
});

it("mantém avisos anteriores legíveis e distingue retenção de fila cheia", async () => {
  const { db, close, event, origin, profile, path } = writerFixture();
  const now = Date.now();
  const earlier = projectActivity({
    origin: new ActivityId("origin"),
    seq: 0,
    occurredAtMs: now,
    subject: "observation",
    phase: "gap",
    reason: "capacity",
  });
  const previous = new ActivityStore(db, { profile, now: () => now });
  const writer = new ActivityWriter(path, {
    profile,
    capacity: 1,
    history: { maxItems: 2 },
    now: () => now,
  });
  try {
    previous.append([earlier]);
    const baseline = readActivity(db, { now: () => now });
    expect(baseline.events).toEqual([earlier]);
    expect(baseline.events[0]).not.toHaveProperty("reason");
    expect(baseline.gap).toBe(false);
    const pending = writer.publish(event(0, now));
    expect(await writer.publish(event(1, now))).toBe(false);
    expect(await pending).toBe(true);
    const page = readActivity(db, { now: () => now });
    expect(page.gap).toBe(true);
    expect(page.events).toEqual([
      event(0, now),
      {
        version: 1,
        origin: ActivityId.read(origin, "origin"),
        occurredAtMs: now,
        seq: 1,
        subject: "observation",
        phase: "gap",
        reason: "capacity",
      },
    ]);
    expect(readActivity(db, { now: () => now, after: page.next }).events).toEqual([]);
  } finally {
    writer.close();
    previous.close();
    close();
  }
});

/** O leitor v1 selecionava só estas colunas e exigia a forma exata de gap. */
function legacyPage(db: Database.Database, after = 0) {
  const rows = db
    .prepare(
      "SELECT position,payload FROM activity_events WHERE position>? AND expires_ms>? ORDER BY position LIMIT 128",
    )
    .all(after, Date.now()) as { position: number; payload: string }[];
  return {
    next: rows.at(-1)?.position ?? after,
    events: rows.map(({ payload }) => {
      const event = JSON.parse(payload) as PublicActivity;
      if (event.subject === "observation" && event.phase === "gap") {
        expect(Object.keys(event).sort()).toEqual([
          "occurredAtMs",
          "origin",
          "phase",
          "seq",
          "subject",
          "version",
        ]);
      }
      return event;
    }),
  };
}

it("mantém a página v1 legível após a saturação, por cursor e ao reabrir", async () => {
  await (await finishedTasks(1)).finish();
  const path = stateDatabasePath(environment);
  const opened = new Database(path, { readonly: true });
  try {
    const initial = legacyPage(opened);
    expect(initial.events).toHaveLength(3);

    await (await finishedTasks(22)).finish();
    await (await finishedTasks(1)).finish();
    const resumed = legacyPage(opened, initial.next);
    expect(resumed.events.filter((event) => event.subject === "task")).toHaveLength(67);
    expect(resumed.events.filter((event) => event.subject === "observation")).toEqual([
      {
        version: 1,
        origin: resumed.events[0]?.origin,
        seq: 64,
        occurredAtMs: expect.any(Number) as unknown,
        subject: "observation",
        phase: "gap",
      },
    ]);
    expect(resumed.events.slice(-3).map((event) => event.phase)).toEqual([
      "assigned",
      "started",
      "completed",
    ]);
    const reopened = new Database(path, { readonly: true });
    try {
      expect(legacyPage(reopened).events).toEqual([...initial.events, ...resumed.events]);
    } finally {
      reopened.close();
    }
    expect(
      readProfileActivity({ environment })?.events.filter((event) => event.reason === "capacity"),
    ).toHaveLength(1);
  } finally {
    opened.close();
  }
}, 15_000);

function gapReasonColumn(db: Database.Database): unknown {
  return db
    .prepare("SELECT type FROM pragma_table_info('activity_events') WHERE name=?")
    .pluck()
    .get("gap_reason");
}

it("lê banco v1 sem a coluna em modo só leitura e só migra na abertura de escrita", () => {
  const { db, close, event, origin, profile, path } = writerFixture();
  const now = Date.now();
  const task = event(0, now);
  const earlier = projectActivity({
    origin,
    seq: 1,
    occurredAtMs: now,
    subject: "observation",
    phase: "gap",
  });
  try {
    const old = new ActivityStore(db, { profile, now: () => now });
    old.append([task, earlier]);
    old.close();
    if (gapReasonColumn(db)) db.exec("ALTER TABLE activity_events DROP COLUMN gap_reason");
    expect(gapReasonColumn(db)).toBeUndefined();
  } finally {
    close();
  }
  const previousBytes = readFileSync(path);
  expect(readProfileActivity({ environment })?.events).toEqual([task, earlier]);
  expect(readFileSync(path)).toEqual(previousBytes);

  const migrated = openStateForEnvironment(environment);
  try {
    expect(gapReasonColumn(migrated.database)).toBe("TEXT");
    expect(readActivity(migrated.database).events).toEqual([task, earlier]);
    expect(() =>
      migrated.database.exec("UPDATE activity_events SET gap_reason='retention'"),
    ).toThrow("CHECK constraint failed");
  } finally {
    migrated.close();
  }
});
