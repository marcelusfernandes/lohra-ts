import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";

import { afterEach, beforeEach, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { openStateDatabase, stateDatabasePath } from "../src/state/connection.js";
import { ActivityId, projectActivity } from "../src/watch/activity.js";
import { ActivityStore } from "../src/watch/store.js";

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
  await monitor.until((text) => text.includes('"seq":399,'));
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
