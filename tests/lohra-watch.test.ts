import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { arch, release } from "node:os";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";

import { afterEach, beforeEach, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { openStateDatabase, stateDatabasePath } from "../src/state/connection.js";
import { ActivityId, projectActivity, type PublicActivity } from "../src/watch/activity.js";
import { ActivityStore } from "../src/watch/store.js";
import type { WatchLine } from "../src/watch/terminal-render.js";
import { resident } from "./fixtures/lohra-watch/gateway.js";
import { recorded } from "./fixtures/lohra-watch/entrega.js";
import { terminalProducer } from "./fixtures/lohra-watch/terminal-producer.js";

const marker = "WATCH_PRIVADO_\u202e\x1b[2J";
const cleanup: (() => void | Promise<void>)[] = [];
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lohra-watch-terminal-"));
});
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
  rmSync(home, { recursive: true, force: true });
});

function watch(args: readonly string[], profile?: string) {
  const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "watch", ...args], {
    env: { ...process.env, HOME: home, LOHRA_HOME: join(home, "lohra"), LOHRA_PROFILE: profile },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    stderr += text;
  });
  const lines: { value: string; at: number }[] = [];
  const stdout = createInterface({ input: child.stdout });
  stdout.on("line", (value) => lines.push({ value, at: Date.now() }));
  const done = once(child, "close");
  cleanup.push(async () => {
    child.kill("SIGKILL");
    await done;
  });
  const output = () => lines.map(({ value }) => value).join("\n");
  async function until(matches: (text: string) => boolean) {
    const deadline = Date.now() + 4_500;
    while (!matches(output()) && child.exitCode === null && Date.now() < deadline) await pause(20);
    expect(output(), stderr).toSatisfy(matches);
  }
  return { child, done, lines, output, until, stderr: () => stderr };
}

function terminalProfile(profile: string, history?: { maxItems: number; maxAgeMs: number }) {
  const environment = { LOHRA_HOME: join(home, "lohra"), LOHRA_PROFILE: profile };
  const path = stateDatabasePath(environment);
  const { database } = openStateDatabase(path, { environment });
  cleanup.push(() => {
    if (database.open) database.close();
  });
  const common = {
    profile: new ActivityId("profile"),
    origin: new ActivityId("origin"),
    turn: new ActivityId("turn"),
    session: new ActivityId("session"),
    task: new ActivityId("task"),
    agent: new ActivityId("agent"),
    attemptId: new ActivityId("attempt"),
    relation: "root",
  };
  const store = new ActivityStore(database, {
    profile: common.profile,
    ...(history === undefined ? {} : { history }),
  });
  cleanup.push(() => {
    store.close();
  });
  let seq = 0;
  const write = (fact: object, at = Date.now()) => {
    const event = projectActivity({
      ...common,
      seq: seq++,
      occurredAtMs: at,
      prompt: marker,
      ...fact,
    });
    const result = store.append([event]);
    expect(result.accepted).toBe(1);
    return event;
  };
  return { ...common, store, write, path };
}

it("descobre o comando e anuncia as opções sem precisar de provedor", async () => {
  const out: string[] = [];
  const err: string[] = [];
  const io = {
    environment: { LOHRA_HOME: join(home, "lohra") },
    stdout: (text: string) => {
      out.push(text);
    },
    stderr: (text: string) => {
      err.push(text);
    },
  };
  expect(await runCli(["--help"], io)).toBe(0);
  expect(out.join("")).toMatch(/^\s+watch\s+/m);
  expect(await runCli(["watch", "--help"], io)).toBe(0);
  for (const flag of ["--profile", "--session", "--json"]) expect(out.join("")).toContain(flag);
  expect(err).toEqual([]);
  expect(existsSync(io.environment.LOHRA_HOME)).toBe(false);
});

it("aguarda sem criar o perfil e interrompe só o leitor com Ctrl+C", async () => {
  const monitor = watch(["--json", "--profile", "azul"], "ignorado");
  await monitor.until((text) => text.includes('"code":"waiting"'));
  expect(monitor.output()).toContain('"profile":"azul"');
  expect(existsSync(join(home, "lohra"))).toBe(false);
  const writer = terminalProfile("azul");
  const event = writer.write({ subject: "task", phase: "started" });
  await monitor.until((text) => text.includes(String(event.session)));
  monitor.child.kill("SIGINT");
  expect(await monitor.done).toEqual([130, null]);
  expect(writer.write({ subject: "task", phase: "completed" }).seq).toBe(1);
});

it("recupera ferramenta ativa, segue seu desfecho e não mistura sessões nem perfis", async () => {
  const writer = terminalProfile("azul");
  writer.write({ subject: "task", phase: "started" });
  const call = new ActivityId("call");
  const startedAtMs = Date.now() - 700;
  const start = writer.write({ call, subject: "tool", tool: "mcp", phase: "started" }, startedAtMs);
  const other = writer.write({
    session: new ActivityId("session"),
    subject: "task",
    phase: "started",
  });
  const otherProfile = terminalProfile("verde").write({ subject: "task", phase: "started" });
  const monitor = watch(["--json", "--session", String(start.session)], "azul");
  await monitor.until((text) => text.includes('"startedAtMs":' + String(startedAtMs)));
  const finish = writer.write({
    call,
    subject: "tool",
    tool: "mcp",
    phase: "failed",
    error: marker,
  });
  await monitor.until((text) => text.includes('"type":"event","event":' + JSON.stringify(finish)));
  expect(monitor.output()).not.toContain(marker);
  expect(monitor.output()).not.toContain(String(other.session));
  expect(monitor.output()).not.toContain(String(otherProfile.session));
  expect(monitor.output()).toContain('"status":"open"');
  expect(
    monitor.lines.filter(
      ({ value }) => value.includes('"type":"event"') && value.includes(String(finish.call)),
    ),
  ).toHaveLength(2);
});

it("drena as páginas, mantém a ordem e informa a parte retida", async () => {
  const writer = terminalProfile("azul", { maxItems: 385, maxAgeMs: 60_000 });
  for (let i = 0; i < 400; i++) writer.write({ subject: "task", phase: "started" });
  const monitor = watch(["--json"], "azul");
  await waitFor(monitor, () => timeline(monitor).some(({ event }) => event.seq === 399));
  const events = monitor.lines.flatMap(({ value, at }) => {
    const line = JSON.parse(value) as { type: string; event?: { seq: number } };
    return line.type === "event" && line.event ? [{ seq: line.event.seq, at }] : [];
  });
  expect(events.map(({ seq }) => seq)).toEqual(
    Array.from({ length: 385 }, (_, index) => index + 15),
  );
  expect((events.at(-1)?.at ?? 0) - (events[0]?.at ?? 0)).toBeLessThan(675);
  expect(monitor.output()).toContain('"code":"gap"');
});

function records(monitor: ReturnType<typeof watch>) {
  return monitor.lines.map(({ value, at }) => ({ line: JSON.parse(value) as WatchLine, at }));
}

function timeline(monitor: ReturnType<typeof watch>) {
  return records(monitor).flatMap(({ line, at }) =>
    line.type === "event" ? [{ event: line.event, at }] : [],
  );
}

function count(monitor: ReturnType<typeof watch>, match: Partial<PublicActivity>) {
  return timeline(monitor).filter(({ event }) =>
    Object.entries(match).every(([key, value]) => event[key] === value),
  ).length;
}

function waitFor(monitor: ReturnType<typeof watch>, condition: () => boolean) {
  return monitor.until(condition);
}

it("reconecta após perda local e separa lacuna, silêncio e desfecho", async () => {
  const writer = terminalProfile("azul", { maxItems: 8, maxAgeMs: 60_000 });
  const first = writer.write({ subject: "task", phase: "started" });
  const fast = watch(["--json"], "azul");
  const slow = watch(["--json"], "azul");
  const hasSeq = (monitor: ReturnType<typeof watch>, seq: number) =>
    timeline(monitor).some(({ event }) => event.seq === seq);
  await Promise.all([waitFor(fast, () => hasSeq(fast, 0)), waitFor(slow, () => hasSeq(slow, 0))]);

  slow.child.kill("SIGSTOP");
  for (let group = 0; group < 4; group++) {
    for (let member = 0; member < 4; member++) writer.write({ subject: "task", phase: "waiting" });
    await waitFor(fast, () => hasSeq(fast, 4 * (group + 1)));
  }
  expect(fast.output()).not.toContain('"code":"gap"');
  slow.child.kill("SIGCONT");
  await slow.until((text) => text.includes('"code":"gap"') && hasSeq(slow, 16));
  expect(timeline(slow).map(({ event }) => event.seq)).toEqual([0, 9, 10, 11, 12, 13, 14, 15, 16]);
  expect(timeline(fast).map(({ event }) => event.seq)).toEqual(
    Array.from({ length: 17 }, (_, index) => index),
  );

  const directory = dirname(writer.path);
  renameSync(directory, directory + "-fora");
  try {
    await fast.until((text) => text.includes('"code":"unavailable","reason":"missing"'));
  } finally {
    renameSync(directory + "-fora", directory);
  }
  const restored = writer.write({ subject: "task", phase: "resumed" });
  await fast.until(
    (text) => text.includes('"code":"reconnected"') && hasSeq(fast, Number(restored.seq)),
  );
  expect(timeline(fast).filter(({ event }) => event.seq === restored.seq)).toHaveLength(1);
  expect(timeline(fast).filter(({ event }) => event.seq === first.seq)).toHaveLength(1);
  writer.store.close();
  await fast.until((text) => text.includes('"status":"no_signal"'));
  expect(count(fast, { phase: "completed" })).toBe(0);
  renameSync(directory, directory + "-anterior");
  const replacement = terminalProfile("azul").write({ subject: "task", phase: "started" });
  await fast.until(
    (text) =>
      text.includes('"code":"gap","reason":"cursor"') &&
      timeline(fast).some(({ event }) => event.origin === replacement.origin),
  );
  expect(timeline(fast).filter(({ event }) => event.origin === replacement.origin)).toEqual([
    expect.objectContaining({ event: replacement }),
  ]);
}, 12_000);

it("renderiza estados em terminal estreito e evita colisão de prefixos", async () => {
  const { WatchTerminal } = await import("../src/watch/terminal-render.js");
  const writer = terminalProfile("azul");
  const root = writer.write({ subject: "task", phase: "started" });
  if (root.subject !== "task") throw new Error("a fixture não publicou a tarefa");
  const first = {
    ...root,
    session: "12345678-aaaa-4aaa-8aaa-bbbbbbbbbbbb",
  };
  const second = {
    ...root,
    session: "12345678-bbbb-4bbb-8bbb-aaaaaaaaaaaa",
    subject: "tool",
    phase: "refused",
    tool: "mcp",
    call: "12345678-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  } as const;
  const missing = { ...second, phase: "waiting", waitingFor: "permission" } as const;
  const terminal = new WatchTerminal();
  const text = terminal.line(
    {
      type: "snapshot",
      state: [
        { event: first, status: "open", startedAtMs: first.occurredAtMs },
        { event: second, status: "ended", startedAtMs: null },
        { event: missing, status: "no_signal", startedAtMs: null },
      ],
    },
    28,
    first.occurredAtMs + 800,
  );
  expect(text).toContain("Sessão 12345678\n");
  expect(text).toContain("Sessão 12345678b\n");
  expect(text).toContain("0,8 s");
  expect(text).toContain("recusada");
  expect(text).toContain("início indisponível");
  expect(text).toContain("sem sinal");
  expect(text).toContain("por permissão");
  expect(text).not.toContain("\x1b");
  expect(text).not.toContain("\u202e");
  expect(text.split("\n").every((line) => line.length <= 28)).toBe(true);
  expect(terminal.line({ type: "event", event: second }, 28, Date.now())).toMatch(
    /Sessão\s+12345678b/u,
  );
});

it.each([28, 37, 38, 80])(
  "seleciona cada sessão pelo UUID copiado de um terminal de %d colunas",
  async (columns) => {
    const { WatchTerminal } = await import("../src/watch/terminal-render.js");
    const writer = terminalProfile("azul");
    const first = writer.write({ subject: "task", phase: "started" });
    const second = writer.write({
      session: new ActivityId("session"),
      subject: "task",
      phase: "started",
    });
    const original = [first, second];
    const rendered = new WatchTerminal().line(
      {
        type: "snapshot",
        state: original.map((event) => ({
          event,
          status: "open",
          startedAtMs: Number(event.occurredAtMs),
        })),
      },
      columns,
      Date.now(),
    );
    expect(rendered.split("\n").every((line) => line.length <= columns)).toBe(true);
    const copied = [...rendered.matchAll(/^Sessão [a-f0-9-]+\n((?: {2}[a-f0-9-]+\n)+)/gmu)].map(
      (match) => match[1]?.slice(0, -1) ?? "",
    );
    expect(copied).toHaveLength(2);
    for (const value of copied) expect(value.includes("\n")).toBe(columns < 38);

    for (const [index, value] of copied.entries()) {
      const argument = index === 0 ? value.slice(2) : value;
      const monitor = watch(["--json", "--session", argument], "azul");
      const expected = original[index];
      const other = original[1 - index];
      expect(expected?.session).toEqual(expect.any(String));
      await waitFor(monitor, () =>
        timeline(monitor).some(({ event }) => event.session === expected?.session),
      );
      expect(records(monitor)[0]?.line).toMatchObject({
        type: "watch",
        session: expected?.session,
      });
      expect(timeline(monitor).map(({ event }) => event)).toEqual([expected]);
      expect(monitor.output()).not.toContain(String(other?.session));
      monitor.child.kill("SIGINT");
      expect(await monitor.done).toEqual([130, null]);
    }
  },
  15_000,
);

it("não repete valores externos ao recusar perfil, sessão e opções inválidas", async () => {
  const root = join(home, "lohra");
  const uuid = "12345678-aaaa-4aaa-8aaa-bbbbbbbbbbbb";
  const head = uuid.slice(0, 26);
  const tail = uuid.slice(26);
  const invalid = [
    marker,
    uuid.slice(0, 8),
    uuid.replaceAll("-", ""),
    uuid + "\n",
    "   " + uuid,
    head + "\n " + tail,
    head + "\n\t" + tail,
    head + "\r\n  " + tail,
    head + "\n  \u202e" + tail,
    uuid.slice(0, 8) + "\n  " + uuid.slice(8, 25) + "\n  " + uuid.slice(25),
    uuid + "\n  " + uuid,
  ];
  const cases = [
    ...invalid.map((value) => ["--session", value]),
    ["--profile", marker],
    ["--json=" + marker],
  ];
  for (const args of cases) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(["watch", ...args], {
      environment: { LOHRA_HOME: root },
      stdout: (text) => {
        stdout.push(text);
      },
      stderr: (text) => {
        stderr.push(text);
      },
    });
    expect(code).toBe(2);
    expect(stderr.join("")).not.toContain("WATCH_PRIVADO");
    expect(stdout).toEqual([]);
  }
  expect(existsSync(root)).toBe(false);
});

const results: unknown[] = [];
const report = process.env.LOHRA_WATCH_PROOF_FILE;
function p95(values: readonly number[]) {
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
}

it.each(["raiz", "avulsas", "workflow", "mista"] as const)(
  "mede efeitos e latência em subprocessos · %s",
  async (scenario) => {
    let reference: { usage: unknown; providerRequests: number; effects: string[] } | undefined;
    for (const mode of ["sem-leitor", "dois-leitores"] as const) {
      const profile = scenario + "-" + mode;
      const directory = join(home, "lohra", "profiles", profile);
      mkdirSync(directory, { recursive: true });
      const first = mode === "dois-leitores" ? watch(["--json"], profile) : undefined;
      await first?.until((text) => text.includes('"code":"waiting"'));
      const liveAt = Date.now();
      const producer = await terminalProducer(directory, cleanup);
      let late: ReturnType<typeof watch> | undefined;
      let lateLiveAt = Infinity;
      let producerRssBytes = 0;
      let readerRssBytes: number | null = null;
      let secondReaderRssBytes: number | null = null;
      let barrierMs = 0;
      const effect = await producer.run(scenario, async (expected) => {
        const arrivedAt = Date.now();
        if (expected > 0)
          expect(producer.effects().filter(({ phase }) => phase === "dispatch")).toHaveLength(
            expected,
          );
        producerRssBytes = resident(producer.child.pid);
        if (first) {
          const mcp = { subject: "tool", tool: "mcp", phase: "started" } as const;
          const leaf = { subject: "task", relation: "workflow", phase: "started" } as const;
          await waitFor(first, () =>
            expected > 0 ? count(first, mcp) === expected : count(first, leaf) > 0,
          );
          if (!late) {
            late = watch(["--json"], profile);
            const reader = late;
            await waitFor(reader, () =>
              records(reader).some(
                ({ line }) =>
                  line.type === "snapshot" &&
                  line.state.filter(
                    ({ event, status, startedAtMs }) =>
                      status === "open" &&
                      startedAtMs !== null &&
                      (expected > 0
                        ? event.subject === "tool" && event.tool === "mcp"
                        : event.subject === "task" && event.relation === "workflow"),
                  ).length >= (expected || 1),
              ),
            );
            lateLiveAt = Date.now();
            secondReaderRssBytes = resident(reader.child.pid);
          }
          readerRssBytes = resident(first.child.pid);
          if (expected > 0) {
            expect(producer.effects().every(({ phase }) => phase === "dispatch")).toBe(true);
            if (scenario === "avulsas") {
              first.child.kill("SIGINT");
              expect(await first.done).toEqual([130, null]);
            }
          }
        }
        barrierMs += Date.now() - arrivedAt;
      });
      const runtimeMs = Date.now() - producer.startedAt;
      const expected = {
        usage: effect.usage,
        providerRequests: effect.providerRequests,
        effects: effect.effects.map(({ label, phase }) => label + ":" + phase).sort(),
      };
      if (mode === "sem-leitor") reference = expected;
      else expect(expected).toEqual(reference);
      const countActions = scenario === "raiz" ? 2 : scenario === "workflow" ? 0 : 3;
      expect(effect.effects).toHaveLength(countActions * 2);
      expect(
        new Set(
          effect.effects.filter(({ phase }) => phase === "dispatch").map(({ label }) => label),
        ).size,
      ).toBe(countActions);
      let delays: number[] = [];
      if (late && first) {
        const reader = late;
        await waitFor(
          reader,
          () => count(reader, { subject: "task", relation: "root", phase: "completed" }) === 1,
        );
        const lines = timeline(reader);
        const all = lines.map(({ event }) => event);
        expect(new Set(all.map(({ origin, seq }) => JSON.stringify([origin, seq]))).size).toBe(
          all.length,
        );
        expect(count(reader, { subject: "task", relation: "direct", phase: "started" })).toBe(
          scenario === "avulsas" || scenario === "mista" ? 3 : 0,
        );
        expect(count(reader, { subject: "task", relation: "direct", phase: "failed" })).toBe(
          scenario === "avulsas" || scenario === "mista" ? 1 : 0,
        );
        const mcp = (phase: string) =>
          all.filter(
            (event) => event.subject === "tool" && event.tool === "mcp" && event.phase === phase,
          );
        const calls = mcp("started");
        const terminal = [...mcp("completed"), ...mcp("failed")];
        expect(calls).toHaveLength(countActions);
        expect(new Set(calls.map(({ call }) => call)).size).toBe(countActions);
        expect(calls.map(({ call }) => call).sort()).toEqual(
          terminal.map(({ call }) => call).sort(),
        );
        expect(mcp("failed")).toHaveLength(countActions > 0 ? 1 : 0);
        const workflow = all.filter(
          (event) =>
            event.relation === "workflow" && event.subject === "tool" && event.tool === "read_file",
        );
        const isWorkflow = scenario === "workflow" || scenario === "mista";
        const workflowStarts = workflow.filter(({ phase }) => phase === "started");
        const workflowEnds = workflow.filter(({ phase }) => phase === "completed");
        expect(workflowStarts).toHaveLength(isWorkflow ? 1 : 0);
        expect(workflowStarts.map(({ call }) => call)).toEqual(
          workflowEnds.map(({ call }) => call),
        );
        expect(workflowStarts.every(({ agent }) => agent === null)).toBe(true);
        for (const monitor of [first, reader]) {
          for (const text of [monitor.output(), monitor.stderr()]) {
            for (const forbidden of ["WATCH_PRIVADO", "\\u202e", "\\u001b", "\x1b", "\u202e"])
              expect(text).not.toContain(forbidden);
          }
          expect(
            monitor
              .stderr()
              .replace(/^\(node:\d+\) ExperimentalWarning: SQLite[^\n]*\n\(Use [^\n]+\n/gmu, ""),
          ).toBe("");
        }
        // A primeira conexão já estava pronta antes do produtor; a segunda só
        // entra na latência para eventos após o início da sessão de leitura.
        const fromFirst = timeline(first).filter(
          ({ event }) => Number(event.occurredAtMs) >= liveAt,
        );
        const fromLiveReaders = new Map(
          fromFirst.map((entry) => [JSON.stringify([entry.event.origin, entry.event.seq]), entry]),
        );
        for (const entry of lines) {
          if (Number(entry.event.occurredAtMs) < lateLiveAt) continue;
          const id = JSON.stringify([entry.event.origin, entry.event.seq]);
          if ((fromLiveReaders.get(id)?.at ?? Infinity) > entry.at) fromLiveReaders.set(id, entry);
        }
        const live = [...fromLiveReaders.values()];
        delays = live.map(({ event, at }) => at - Number(event.occurredAtMs));
        expect(delays.length).toBeGreaterThanOrEqual(8);
        expect(delays.every((delay) => delay >= 0)).toBe(true);
        if (report) expect(p95(delays)).toBeLessThanOrEqual(1_000);
        reader.child.kill("SIGINT");
        expect(await reader.done).toEqual([130, null]);
        if (first.child.exitCode === null) {
          first.child.kill("SIGINT");
          expect(await first.done).toEqual([130, null]);
        }
      }
      const { bytes, disk } = recorded(directory);
      results.push({
        scenario,
        mode,
        providerRequests: expected.providerRequests,
        usage: expected.usage,
        effects: expected.effects,
        barrierMs,
        runtimeMs,
        producerRssBytes,
        readerRssBytes,
        secondReaderRssBytes,
        stateDbBytes: disk,
        eventPayloadBytes: bytes,
        samples: delays.length,
        p95Ms: p95(delays) ?? null,
        maxMs: delays.length ? Math.max(...delays) : null,
      });
    }
    if (report)
      writeFileSync(
        report + ".terminal.json",
        JSON.stringify(
          {
            platform: process.platform,
            arch: arch(),
            release: release(),
            node: process.version,
            results,
          },
          null,
          2,
        ) + "\n",
      );
  },
  30_000,
);
