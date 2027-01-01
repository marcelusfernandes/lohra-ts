import { spawn, type SpawnOptions } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, openSync, closeSync, readFileSync, rmSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openStateDatabase, stateDatabasePath } from "../src/state/connection.js";
import { ActivityId, projectActivity } from "../src/watch/activity.js";
import { ActivityStore } from "../src/watch/store.js";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const fixture = (name: string) =>
  fileURLToPath(new URL("./fixtures/encerrar-watch-sem-leitor/" + name, import.meta.url));
const loader = import.meta.resolve("tsx");
const waiting = { text: "Aguardando atividade observável.", json: '"code":"waiting"' };

type Format = keyof typeof waiting;
type Exit = { code: number | null; signal: NodeJS.Signals | null };
const cleanups: (() => Promise<void>)[] = [];
let folder: string;
let home: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "lohra-watch-pipe-"));
  home = join(folder, "perfil");
});
afterEach(async () => {
  try {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

async function until(condition: () => boolean, timeoutMs: number) {
  const deadline = performance.now() + timeoutMs;
  while (!condition() && performance.now() < deadline) await pause(15);
}

function launch(
  format: Format,
  options: {
    pipe?: boolean;
    output?: number | Socket;
    fault?: readonly ["darwin" | "linux", "EPIPE" | "EIO", ("datagram" | "tcp")?];
  } = {},
) {
  const args = options.fault
    ? [
        "--import",
        loader,
        "--import",
        fixture("probe-error.ts"),
        fixture("monitor.ts"),
        home,
        format,
        ...options.fault.filter((value) => value !== undefined),
      ]
    : ["--import", loader, cli, "watch", ...(format === "json" ? ["--json"] : [])];
  const spawnOptions: SpawnOptions = {
    detached: options.pipe ?? false,
    env: { LOHRA_HOME: home },
    stdio: ["ignore", options.output ?? "pipe", "pipe"],
  };
  const command = options.pipe ? "/bin/bash" : process.execPath;
  const childArgs = options.pipe
    ? [
        "-c",
        'lines=$1; shift; set -o pipefail; "$@" | /usr/bin/head -n "$lines"',
        "watch",
        format === "json" ? "2" : "3",
        process.execPath,
        ...args,
      ]
    : args;
  const child = spawn(command, childArgs, spawnOptions);
  let stdout = "";
  let stderr = "";
  let exit: Exit | undefined;
  let spawnError: Error | undefined;
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  child.once("error", (error) => (spawnError = error));
  child.once("close", (code, signal) => (exit = { code, signal }));

  async function waitExit(timeoutMs = 2_000) {
    await until(() => exit !== undefined, timeoutMs);
    expect(spawnError).toBeUndefined();
    expect(exit, stderr || "Watch ainda está em execução").toBeDefined();
    return exit;
  }

  cleanups.push(async () => {
    if (exit === undefined) {
      if (options.pipe && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
        }
      } else child.kill("SIGKILL");
    }
    await waitExit();
  });
  return {
    child,
    stdout: () => stdout,
    stderr: () => stderr,
    running: () => exit === undefined,
    async waitFor(text: string, read = () => stdout) {
      await until(() => read().includes(text) || exit !== undefined, 4_000);
      expect(read(), stderr).toContain(text);
    },
    waitExit,
  };
}

function watchFile(path: string, fault?: readonly ["darwin", "EIO", "datagram"]) {
  const descriptor = openSync(path, "w");
  try {
    return launch("json", { output: descriptor, ...(fault === undefined ? {} : { fault }) });
  } finally {
    closeSync(descriptor);
  }
}

it("pula a sonda quando o descritor é socket, mas o stdout do Node não é de fluxo", async () => {
  const path = join(folder, "datagrama.ndjson");
  const monitor = watchFile(path, ["darwin", "EIO", "datagram"]);
  await monitor.waitFor(waiting.json, () => readFileSync(path, "utf8"));
  await pause(550);
  expect(monitor.running(), monitor.stderr()).toBe(true);
  monitor.child.kill("SIGINT");
  expect(await monitor.waitExit()).toEqual({ code: 130, signal: null });
}, 8_000);

it("dispensa a sonda ociosa no TCP e deixa Ctrl+C encerrar o monitor", async () => {
  const server = createServer();
  let reader: Socket | undefined;
  let writer: Socket | undefined;
  try {
    const listening = once(server, "listening", { signal: AbortSignal.timeout(2_000) });
    server.listen(0, "127.0.0.1");
    await listening;
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("prova TCP sem porta");
    const connection = once(server, "connection", { signal: AbortSignal.timeout(2_000) });
    reader = createConnection({ host: "127.0.0.1", port: address.port });
    let received = "";
    reader.setEncoding("utf8").on("data", (chunk: string) => (received += chunk));
    reader.on("error", (error) => {
      received += error.message;
    });
    [writer] = (await connection) as [Socket];
    const monitor = launch("json", { output: writer, fault: ["darwin", "EIO", "tcp"] });
    writer.destroy();
    await monitor.waitFor(waiting.json, () => received);
    reader.destroy();
    await pause(550);
    expect(monitor.running(), monitor.stderr()).toBe(true);
    monitor.child.kill("SIGINT");
    expect(await monitor.waitExit()).toEqual({ code: 130, signal: null });
  } finally {
    reader?.destroy();
    writer?.destroy();
    server.close();
  }
}, 8_000);

it("recolhe o monitor ocioso diante de EPIPE simulado em qualquer runner", async () => {
  const monitor = launch("json", { fault: ["darwin", "EPIPE"] });
  await monitor.waitFor(waiting.json);
  expect(await monitor.waitExit()).toEqual({ code: 0, signal: null });
  expect(existsSync(home)).toBe(false);
}, 8_000);

it("repassa falha de saída diferente de EPIPE e deixa outras plataformas sem a sonda", async () => {
  const darwin = launch("json", { fault: ["darwin", "EIO"] });
  const linux = launch("json", { fault: ["linux", "EIO"] });
  await Promise.all([darwin.waitFor(waiting.json), linux.waitFor(waiting.json)]);
  expect(await darwin.waitExit()).toEqual({ code: 1, signal: null });
  expect(darwin.stderr()).toContain("falha da sonda simulada");
  await pause(550);
  expect(linux.running()).toBe(true);
  linux.child.kill("SIGINT");
  expect(await linux.waitExit()).toEqual({ code: 130, signal: null });
}, 8_000);

it.skipIf(process.platform !== "darwin").each(["text", "json"] as const)(
  "fecha com êxito após o consumidor de pipe real fechar (%s)",
  async (format) => {
    const monitor = launch(format, { pipe: true });
    await monitor.waitFor(waiting[format]);
    const observedAt = performance.now();
    const exit = await monitor.waitExit();
    expect(exit).toEqual({ code: 0, signal: null });
    expect(existsSync(home)).toBe(false);
    console.info({
      format,
      transport: "pipe",
      exit,
      observedLatencyMs: Math.round(performance.now() - observedAt),
    });
  },
  8_000,
);

it.skipIf(process.platform !== "darwin").each(["text", "json"] as const)(
  "preserva leitor conectado e termina quando ele fecha o socket ocioso (%s)",
  async (format) => {
    const monitor = launch(format);
    await monitor.waitFor(waiting[format]);
    const initial = monitor.stdout();
    expect(initial.trimEnd().split("\n")).toHaveLength(format === "json" ? 2 : 3);
    if (format === "json") {
      expect(
        initial
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line) as unknown),
      ).toEqual([
        { type: "watch", profile: null, session: null },
        { type: "notice", code: "waiting" },
      ]);
    }
    monitor.child.stdout?.pause();
    await pause(550);
    expect(monitor.running()).toBe(true);
    monitor.child.stdout?.resume();
    // Aguarda mais um ciclo com leitura aberta para revelar eventual heartbeat.
    await pause(300);
    expect(monitor.stdout()).toBe(initial);
    expect(existsSync(home)).toBe(false);
    const closedAt = performance.now();
    monitor.child.stdout?.destroy();
    const exit = await monitor.waitExit();
    expect(exit).toEqual({ code: 0, signal: null });
    expect(existsSync(home)).toBe(false);
    console.info({
      format,
      transport: "socket",
      exit,
      bytes: Buffer.byteLength(initial),
      closeLatencyMs: Math.round(performance.now() - closedAt),
    });
  },
  8_000,
);

it.skipIf(process.platform !== "darwin")(
  "mantém arquivo redirecionado e preserva Ctrl+C",
  async () => {
    const path = join(folder, "watch.ndjson");
    const monitor = watchFile(path);
    const read = () => readFileSync(path, "utf8");
    await monitor.waitFor(waiting.json, read);
    const initial = read();
    await pause(550);
    expect(read()).toBe(initial);
    expect(monitor.running()).toBe(true);
    expect(existsSync(home)).toBe(false);
    monitor.child.kill("SIGINT");
    expect(await monitor.waitExit()).toEqual({ code: 130, signal: null });
  },
  8_000,
);

it.skipIf(process.platform !== "darwin")(
  "mantém outro leitor e a tarefa após fechar o primeiro leitor",
  async () => {
    const connected = launch("json");
    const departing = launch("json");
    await Promise.all([connected.waitFor(waiting.json), departing.waitFor(waiting.json)]);
    const environment = { LOHRA_HOME: home };
    const { database } = openStateDatabase(stateDatabasePath(environment), { environment });
    const profile = new ActivityId("profile");
    const store = new ActivityStore(database, { profile });
    const identity = {
      profile,
      origin: new ActivityId("origin"),
      turn: new ActivityId("turn"),
      session: new ActivityId("session"),
      task: new ActivityId("task"),
      agent: new ActivityId("agent"),
      attemptId: new ActivityId("attempt"),
      relation: "root",
      subject: "task",
    } as const;
    const emit = (phase: "started" | "completed", seq: number) => {
      const event = projectActivity({ ...identity, phase, seq, occurredAtMs: Date.now() });
      expect(store.append([event]).accepted).toBe(1);
      return '"type":"event","event":' + JSON.stringify(event);
    };
    try {
      const started = emit("started", 0);
      await Promise.all([connected.waitFor(started), departing.waitFor(started)]);
      departing.child.stdout?.destroy();
      expect(await departing.waitExit()).toEqual({ code: 0, signal: null });
      await connected.waitFor(emit("completed", 1));
      connected.child.kill("SIGINT");
      expect(await connected.waitExit()).toEqual({ code: 130, signal: null });
    } finally {
      store.close();
      database.close();
    }
  },
  12_000,
);
