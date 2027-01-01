import { fork, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

import { afterEach, beforeEach, expect, it } from "vitest";
import type { PublicActivity } from "../src/watch/activity.js";
import type { ActivityPage, ActivityReadOptions } from "../src/watch/reader.js";

const privateText = "WATCH_PRIVADO_TAREFA_1321";
type Page = Omit<ActivityPage, "events"> & {
  events: readonly { event: PublicActivity }[];
};

let home: string;
const resources: (() => void | Promise<void>)[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lohra-watch-integracao-"));
});

afterEach(async () => {
  for (const clean of resources.splice(0).reverse()) await clean();
  rmSync(home, { recursive: true, force: true });
});

function track(child: ChildProcess) {
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => {
      resolve({ code, signal });
    });
  });
  resources.push(async () => {
    child.kill("SIGKILL");
    await done;
  });
  return done;
}

async function until<T>(next: () => T | Promise<T>, matches: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 3_500;
  let value = await next();
  while (!matches(value) && Date.now() < deadline) {
    await pause(30);
    value = await next();
  }
  return value;
}

function reader() {
  const child = fork("tests/fixtures/lohra-watch/leitor.ts", [], { execArgv: ["--import", "tsx"] });
  void track(child);
  async function read(options: Partial<ActivityReadOptions> = {}) {
    const reply = once(child, "message");
    child.send({ environment: { LOHRA_HOME: home }, ...options });
    const [result] = (await reply) as [
      { page: Page | null; at: number; rss: number; error?: string },
    ];
    if (result.error) throw new Error(result.error);
    expect(JSON.stringify(result.page)).not.toContain("WATCH_PRIVADO_");
    return result;
  }
  return { child, read };
}

interface Request {
  readonly at: number;
  readonly raw: string;
  readonly response: ServerResponse;
}

async function provider() {
  const requests: Request[] = [];
  const server = createServer((incoming, response) => {
    let raw = "";
    incoming.setEncoding("utf8");
    incoming.on("data", (chunk: string) => (raw += chunk));
    incoming.on("end", () => requests.push({ at: Date.now(), raw, response }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  resources.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("sem endereço do provedor");
  return { requests, url: `http://127.0.0.1:${String(address.port)}/v1` };
}

function respond(request: Request | undefined, text = "WATCH_PRIVADO_RESPOSTA_1321") {
  if (!request) throw new Error("sem solicitação do produtor");
  request.response.writeHead(200, { "Content-Type": "application/json" });
  request.response.end(
    JSON.stringify({
      choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
    }),
  );
}

function chat(url: string, input: string, ...args: readonly string[]) {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "chat", "--json", "--provider", "openrouter", ...args, input],
    {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH,
        LOHRA_HOME: home,
        LOHRA_PROVIDER_BASE_URL: url,
        OPENROUTER_API_KEY: "WATCH_PRIVADO_CREDENCIAL_1321",
        LOHRA_WATCH: "1",
      },
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (buffer: Buffer) => (stdout += buffer.toString()));
  child.stderr.on("data", (buffer: Buffer) => (stderr += buffer.toString()));
  const done = track(child).then((exit) => ({ ...exit, stdout, stderr }));
  return { child, done };
}

function root(page: Page | null, phase: string) {
  const event = page?.events
    .map(({ event }) => event)
    .find(
      (event) => event.subject === "task" && event.relation === "root" && event.phase === phase,
    );
  if (!event || event.subject !== "task") throw new Error("atividade de raiz ausente: " + phase);
  return event;
}

it("publica antes da resposta e conserva a sessão pública em dois turnos de processos distintos", async () => {
  const monitor = reader();
  expect((await monitor.read()).page).toBeNull();
  const fake = await provider();
  const first = chat(fake.url, privateText);
  await until(
    () => fake.requests.length,
    (length) => length === 1,
  );
  expect(fake.requests).toHaveLength(1);

  const middle = reader();
  const active = await until(
    () => middle.read(),
    ({ page }) => !!page?.state.some(({ event }) => event.subject === "provider"),
  );
  const waiting = active.page?.state.filter(({ event }) => event.subject === "provider");
  expect(waiting).toMatchObject([{ status: "open", event: { phase: "waiting" } }]);
  expect(waiting?.[0]?.startedAtMs).toBeGreaterThan(0);
  const firstRoot = root(active.page, "assigned");
  expect(firstRoot.occurredAtMs).toBeLessThanOrEqual(fake.requests[0]?.at ?? 0);
  expect(active.at - firstRoot.occurredAtMs).toBeLessThan(4_000);
  respond(fake.requests[0]);
  const result = await first.done;
  expect(result.code).toBe(0);
  expect(result.stderr).not.toContain("watch:");
  const { session_id: sessionId } = JSON.parse(result.stdout) as { session_id: string };
  expect(firstRoot.session).not.toBe(sessionId);
  const endpoint = root((await monitor.read()).page, "completed");
  expect(endpoint).toMatchObject({ session: firstRoot.session, turn: firstRoot.turn });

  const second = chat(fake.url, privateText + " parte dois", "--session", sessionId);
  await until(
    () => fake.requests.length,
    (length) => length === 2,
  );
  expect(fake.requests).toHaveLength(2);
  respond(fake.requests[1]);
  expect(await second.done).toMatchObject({ code: 0 });
  const page = (await monitor.read({ session: firstRoot.session })).page;
  const assignments = page?.events.filter(
    ({ event }) => event.subject === "task" && event.phase === "assigned",
  );
  expect(assignments).toHaveLength(2);
  expect(assignments?.[1]?.event).toMatchObject({
    session: firstRoot.session,
    agent: firstRoot.agent,
  });
  expect(assignments?.[1]?.event.origin).not.toBe(firstRoot.origin);
}, 12_000);
