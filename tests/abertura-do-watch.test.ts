import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";
import { runCli, runCliOutcome } from "../src/cli.js";
import { openStateDatabase, WorkflowRepository } from "../src/state/index.js";
import { AuditRepository } from "../src/state/audit-repository.js";
import { readProfileActivity } from "../src/watch/reader.js";
import type { PublicActivity } from "../src/watch/activity.js";
import type { WatchLine } from "../src/watch/terminal-render.js";
import { environment, launch, waitFor } from "./fixtures/abertura-do-watch/processo.js";
import { localChats } from "./fixtures/abertura-do-watch/provedor.js";

let home: string;
const cleanup: (() => Promise<void>)[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lohra-abertura-watch-"));
});

afterEach(async () => {
  try {
    for (const close of cleanup.splice(0).reverse()) await close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

function entry(args: readonly string[], trace = false, extra: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      ...(trace ? ["--import", "./tests/fixtures/abertura-do-watch/trace-registration.mjs"] : []),
      "src/cli.ts",
      ...args,
    ],
    {
      encoding: "utf8",
      timeout: 10_000,
      env: { ...environment(home), ...extra },
    },
  );
  if (result.error) throw result.error;
  return result;
}

it("carrega a rota do Watch sem carregar chat, dashboard ou serve", () => {
  const result = entry(["watch", "--help"], true);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("usage: lohra watch");
  expect(result.stderr).toContain("lohra-load: cli\n");
  expect(result.stderr).toContain("lohra-load: commands/watch\n");
  const otherCommands = result.stderr
    .split("\n")
    .filter((line) => /^lohra-load: commands\/(?:chat|dashboard|serve)$/u.test(line));
  expect(otherCommands).toEqual([]);
  expect(existsSync(join(home, "lohra"))).toBe(false);
}, 15_000);

it("preserva ajuda, rejeições e precedência do perfil pelo binário e pela CLI importada", async () => {
  const help = entry(["watch", "-h"], false, { LOHRA_PROFILE: "invalido/perfil" });
  expect(help.status, help.stderr).toBe(0);
  expect(help.stdout).toContain("--session UUID");
  expect(help.stderr).toBe("");

  const cases = [
    {
      args: ["--json=valor-externo"],
      profile: undefined,
      message: "Opções inválidas",
    },
    {
      args: ["--json"],
      profile: "invalido/valor-externo",
      message: "Perfil inválido",
    },
    {
      args: ["--profile", "ensaio", "--session", "valor-externo"],
      profile: "invalido/valor-externo",
      message: "Sessão inválida",
    },
  ];
  for (const { args, profile, message } of cases) {
    const result = entry(["watch", ...args], false, { LOHRA_PROFILE: profile });
    expect(result.status, result.stderr).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(message);
    expect(result.stderr).not.toContain("valor-externo");
  }

  const out: string[] = [];
  const err: string[] = [];
  const io = {
    environment: { ...environment(home), PATH: "" },
    stdout: (text: string) => {
      out.push(text);
    },
    stderr: (text: string) => {
      err.push(text);
    },
  };
  expect(await runCli(["watch", "--help"], io)).toBe(0);
  expect(out).toEqual([help.stdout]);
  expect(await runCliOutcome(["watch", "--session", "valor-externo"], io)).toEqual({
    code: 2,
    failed: false,
  });
  expect(err.join("")).toContain("Sessão inválida");
  expect(existsSync(environment(home).LOHRA_HOME)).toBe(false);
}, 20_000);

it("preserva o workflow watch com eventos pelo mesmo ponto de entrada", () => {
  const base = environment(home).LOHRA_HOME;
  mkdirSync(base);
  const connection = openStateDatabase(join(base, "state.db"), {
    environment: { LOHRA_HOME: base },
  });
  const runId = "fluxo-encerrado";
  try {
    new WorkflowRepository(connection.database).putRunState(runId, {
      name: "ensaio",
      status: "complete",
      owner: null,
      pauseReason: null,
      pausePayloadJson: null,
      specJson: null,
      argsJson: null,
      tokenBudget: null,
      tainted: false,
      progressJson: null,
      auditSegmentId: null,
      updatedAt: 0,
      fence: null,
      holder: null,
      now: 0,
      requireUnleased: true,
    });
    new AuditRepository(connection.database).append(runId, {
      event_type: "workflow.done",
      created_at: 1,
    });
  } finally {
    connection.close();
  }

  const result = entry(["workflow", "watch", runId, "--events"]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("workflow.done");
  expect(result.stdout).toContain(runId.slice(0, 8));
}, 15_000);

type Monitor = ReturnType<typeof launch>;

function events(monitor: Monitor) {
  return monitor.stdout.flatMap(({ text, ...timing }) => {
    const record = JSON.parse(text) as WatchLine;
    return record.type === "event" ? [{ event: record.event, ...timing }] : [];
  });
}

function untilEvent(monitor: Monitor, predicate: (event: PublicActivity) => boolean) {
  return waitFor(
    () => events(monitor).find(({ event }) => predicate(event)),
    () =>
      "o Watch não mostrou o evento esperado: " +
      JSON.stringify(events(monitor)) +
      monitor.stderr(),
  );
}

async function interrupt(monitor: Monitor) {
  expect(monitor.child.kill("SIGINT")).toBe(true);
  expect(await monitor.done).toEqual([130, null]);
}

async function concurrentChats(root: string, observe: boolean) {
  mkdirSync(root);
  const provider = await localChats(root, cleanup);
  const startWatch = (args: string[]) => launch(root, ["watch", ...args], provider.extra, cleanup);
  const early = observe ? startWatch(["--json"]) : undefined;
  if (early) {
    await waitFor(
      () => early.stdout.find(({ text }) => text.includes('"code":"waiting"')),
      () => early.stderr(),
    );
  }

  const contents = ["RESULTADO_PRIVADO_ALFA", "RESULTADO_PRIVADO_BETA"] as const;
  const first = provider.chat("PROVA_ABERTURA_PRIMEIRA", contents[0]);
  await first.begin();
  const started = (event: PublicActivity) => event.subject === "task" && event.phase === "started";
  const one = early && (await untilEvent(early, started));

  const other = provider.chat("PROVA_ABERTURA_SEGUNDA", contents[1]);
  await other.begin();
  const two =
    early &&
    (await untilEvent(early, (event) => started(event) && event.session !== one?.event.session));

  // O segundo leitor é aberto com as duas tarefas esperando no provedor.
  const observedSession = typeof one?.event.session === "string" ? one.event.session : undefined;
  const late = observedSession ? startWatch(["--json", "--session", observedSession]) : undefined;
  const firstVisible =
    late && (await untilEvent(late, ({ session }) => session === observedSession));
  if (observedSession) {
    const text = startWatch(["--session", observedSession]);
    await waitFor(
      () => text.stdout.find(({ text: line }) => line.includes(observedSession)),
      () => text.stderr(),
    );
    await interrupt(text);
  }
  expect(provider.requests).toHaveLength(2);

  const secondDone = await other.finish();
  if (early && two) {
    await untilEvent(
      early,
      (event) =>
        event.session === two.event.session &&
        event.subject === "task" &&
        event.phase === "completed",
    );
  }
  const results = [await first.finish(), secondDone];
  const outputs = results.map(({ exit, output, stdout }, index) => {
    expect(exit).toEqual([0, null]);
    expect(output).toContain(contents[index]);
    const { error, tool_calls, usage_total } = JSON.parse(stdout) as {
      error: unknown;
      tool_calls: { name: string }[];
      usage_total: unknown;
    };
    expect(error).toBeNull();
    const tools = tool_calls.map(({ name }) => name);
    expect(tools).toEqual(["read_file"]);
    return { tools, usage_total };
  });
  expect(provider.requests).toHaveLength(4);

  if (observe) {
    if (!early || !late || !firstVisible || !one || !two)
      throw new Error("faltaram leitores ou sessões no ensaio observado");
    await untilEvent(
      early,
      ({ session, subject, phase }) =>
        session === one.event.session && subject === "task" && phase === "completed",
    );
    await untilEvent(late, ({ subject, phase }) => subject === "task" && phase === "completed");
    const recorded = readProfileActivity({ environment: environment(root) })?.events ?? [];
    for (const session of [one.event.session, two.event.session]) {
      const toolEvents = recorded.filter(
        (event) =>
          event.session === session && event.subject === "tool" && event.tool === "read_file",
      );
      expect(toolEvents.map(({ phase }) => phase)).toEqual(["started", "completed"]);
    }
    expect(events(early).map(({ event }) => event)).toEqual(recorded);
    expect(events(late).map(({ event }) => event)).toEqual(
      recorded.filter(({ session }) => session === observedSession),
    );
    const newer = events(late).filter(
      ({ event }) => Number(event.occurredAtMs) >= late.startedAtMs,
    );
    expect(newer.length).toBeGreaterThan(0);
    expect(firstVisible.fromLaunchMs).toBeGreaterThan(0);
    const delays = newer.map(({ event, arrivedAtMs }) => arrivedAtMs - Number(event.occurredAtMs));
    expect(delays.every((value) => value >= 0)).toBe(true);
    console.info(
      "Abertura simulada (tsx), ms:",
      JSON.stringify({ firstEvent: firstVisible.fromLaunchMs, newEvents: delays }),
    );
    await interrupt(late);
    await interrupt(early);
  }
  return outputs;
}

it("acompanha uma sessão entre duas ativas e preserva as ferramentas e o consumo", async () => {
  const reference = await concurrentChats(join(home, "sem-leitores"), false);
  const observed = await concurrentChats(join(home, "com-leitores"), true);
  expect(observed).toEqual(reference);
}, 30_000);
