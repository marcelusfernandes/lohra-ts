import { fork, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

import Database from "better-sqlite3";
import { resident, webSession } from "./fixtures/lohra-watch/gateway.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { PublicActivity } from "../src/watch/activity.js";
import type { ActivityPage, ActivityReadOptions } from "../src/watch/reader.js";

const privateText = "WATCH_PRIVADO_TAREFA_1321";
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
  const deadline = Date.now() + 4_500;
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
  async function read(options: Partial<ActivityReadOptions> & { time?: number } = {}) {
    const reply = once(child, "message");
    child.send({ environment: { LOHRA_HOME: home }, ...options });
    const [result] = (await reply) as [
      { page: ActivityPage | null; at: number; rss: number; error?: string },
    ];
    if (result.error === "activity: busy") return { ...result, page: null };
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

interface OfferedTool {
  readonly id: string;
  readonly type: "function";
  readonly function: { readonly name: string; readonly arguments: string };
}

function call(name: string, args: object, id = privateText + "_ID") {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } } as const;
}

function respond(
  request: Request | undefined,
  text = "WATCH_PRIVADO_RESPOSTA_1321",
  tools: readonly OfferedTool[] = [],
) {
  if (!request) throw new Error("sem solicitação do produtor");
  const { stream } = JSON.parse(request.raw) as { stream?: boolean };
  const finish_reason = tools.length ? "tool_calls" : "stop";
  const message = tools.length
    ? { role: "assistant", content: null, tool_calls: tools }
    : { role: "assistant", content: text };
  const usage = { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 };
  if (stream) {
    const delta = tools.length
      ? {
          role: "assistant",
          tool_calls: tools.map((tool, index) => ({ ...tool, index })),
        }
      : message;
    request.response.writeHead(200, { "Content-Type": "text/event-stream" });
    request.response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }], usage })}\n\ndata: [DONE]\n\n`,
    );
    return;
  }
  request.response.writeHead(200, { "Content-Type": "application/json" });
  request.response.end(JSON.stringify({ choices: [{ message, finish_reason }], usage }));
}

function chat(url: string, input: string, ...args: readonly string[]) {
  return launchChat(url, input, true, args);
}

function launchChat(url: string, input: string, watch: boolean, args: readonly string[]) {
  return producerProcess(
    ["chat", "--json", "--provider", "openrouter", ...args, input],
    url,
    watch,
  );
}

function producerProcess(args: readonly string[], url: string, watch = true) {
  const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH,
      LOHRA_HOME: home,
      LOHRA_PROVIDER_BASE_URL: url,
      OPENROUTER_API_KEY: "WATCH_PRIVADO_CREDENCIAL_1321",
      LOHRA_WATCH: watch ? "1" : "0",
    },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (buffer: Buffer) => (stdout += buffer.toString()));
  child.stderr.on("data", (buffer: Buffer) => (stderr += buffer.toString()));
  const done = track(child).then((exit) => ({ ...exit, stdout, stderr }));
  return { child, done, stderr: () => stderr };
}

function root(page: ActivityPage | null, phase: string) {
  const event = page?.events.find(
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
    (event) => event.subject === "task" && event.phase === "assigned",
  );
  expect(assignments).toHaveLength(2);
  expect(assignments?.[1]).toMatchObject({
    session: firstRoot.session,
    agent: firstRoot.agent,
  });
  expect(assignments?.[1]?.origin).not.toBe(firstRoot.origin);
  expect(assignments?.[1]?.turn).not.toBe(firstRoot.turn);
  expect(assignments?.[1]?.task).not.toBe(firstRoot.task);
}, 12_000);

function requestAt(fake: Awaited<ReturnType<typeof provider>>, index: number) {
  return until(
    () => fake.requests[index],
    (request) => request !== undefined,
  ).then((request) => {
    if (!request) throw new Error("nenhum POST controlado para " + String(index));
    return request;
  });
}

function events(page: ActivityPage | null) {
  return page?.events ?? [];
}

function taskEvents(page: ActivityPage | null, phase: string) {
  return events(page).filter((event) => event.subject === "task" && event.phase === phase);
}

function toolEvents(page: ActivityPage | null, phase: string, tool: string) {
  return events(page).filter(
    (event): event is Extract<PublicActivity, { subject: "tool" }> =>
      event.subject === "tool" && event.phase === phase && event.tool === tool,
  );
}

function starts(page: ActivityPage | null, relation: string) {
  return taskEvents(page, "started").filter((event) => event.relation === relation);
}

function noDuplicates(page: ActivityPage | null) {
  const all = events(page);
  const ids = new Set(all.map(({ origin, seq }) => JSON.stringify([origin, seq])));
  expect(ids.size).toBe(all.length);
}

function mcpFixture() {
  const ledger = join(home, "efeitos-mcp");
  const barrier = join(home, "liberacao-mcp");
  writeFileSync(
    join(home, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        WATCH_PRIVADO_SERVIDOR: {
          command: process.execPath,
          args: [join(process.cwd(), "tests/fixtures/lohra-watch/mcp.mjs"), ledger, barrier],
        },
      },
    }),
  );
  return {
    ledger,
    release: () => {
      appendFileSync(barrier, "");
    },
    name: "mcp_watch_privado_servidor_read_file",
  };
}

it.each([1, 3])(
  "separa fila de execução para três filhos com %d vagas",
  async (slots) => {
    const fake = await provider();
    const monitor = reader();
    const parent = chat(fake.url, privateText, "--max-parallel", String(slots));
    respond(await requestAt(fake, 0), nullText, [
      call("delegate_task", { tasks: ["A", "B", "C"].map((suffix) => privateText + suffix) }),
    ]);
    await requestAt(fake, slots);
    const { page } = await until(
      () => monitor.read(),
      ({ page }) => starts(page, "direct").length === slots,
    );
    const assigned = taskEvents(page, "assigned").filter((event) => event.relation === "direct");
    const queued = taskEvents(page, "queued").filter((event) => event.relation === "direct");
    const rootTask = root(page, "assigned");
    expect(assigned).toHaveLength(3);
    expect(queued).toHaveLength(3 - slots);
    expect(starts(page, "direct")).toHaveLength(slots);
    expect(fake.requests).toHaveLength(1 + slots);
    expect(new Set(assigned.map((event) => event.childSession)).size).toBe(3);
    expect(new Set(assigned.map((event) => event.turn)).size).toBe(3);
    for (const child of assigned) {
      expect(child).toMatchObject({ session: rootTask.session, parent: rootTask.agent });
      expect(child.childSession).not.toBe(rootTask.session);
    }
    expect(events(page).some((event) => event.relation === "workflow")).toBe(false);

    // Com três vagas, todos já entraram. Termine em ordem inversa à entrada.
    const order = slots === 3 ? [3, 2, 1] : [1, 2, 3];
    for (const index of order) respond(await requestAt(fake, index));
    respond(await requestAt(fake, 4));
    expect((await parent.done).code).toBe(0);
    expect(fake.requests).toHaveLength(5);
    const final = (await monitor.read({ session: rootTask.session })).page;
    expect(
      taskEvents(final, "completed").filter((event) => event.relation === "direct"),
    ).toHaveLength(3);
    expect(toolEvents(final, "started", "delegate_task")).toHaveLength(1);
    noDuplicates(final);
  },
  14_000,
);

const nullText = "";

function workflowSpec(path: string) {
  return {
    meta: { name: "WATCH_PRIVADO_FLUXO" },
    nodes: [
      { id: "agente", type: "agent", prompt: "WATCH_PRIVADO_FILHO_DO_FLUXO" },
      {
        id: "arquivo",
        type: "call",
        tool: "read_file",
        args: { path },
        depends_on: ["agente"],
      },
    ],
  };
}

function toolOutput(request: Request, name: string) {
  const { messages } = JSON.parse(request.raw) as {
    messages: readonly { role: string; name?: string; content: string; tool_call_id?: string }[];
  };
  return messages.findLast(
    (message) => message.role === "tool" && message.tool_call_id === privateText + name,
  )?.content;
}

function valueFrom(content: string | undefined): unknown {
  if (content === undefined) throw new Error("falta saída da ferramenta controlada");
  return JSON.parse(content) as unknown;
}

it.each([false, true])(
  "correlaciona workflow com ferramenta, combinação avulsa %s",
  async (combined) => {
    const file = join(home, "WATCH_PRIVADO_ARQUIVO");
    writeFileSync(file, "WATCH_PRIVADO_ARQUIVO_RESULTADO");
    writeFileSync(join(home, "workflow_policy.json"), JSON.stringify({ fs_allow: [file] }));
    const fake = await provider();
    const monitor = reader();
    const parent = chat(fake.url, privateText, "--max-parallel", "3");
    let index = 0;
    const next = () => requestAt(fake, index++);
    if (combined) {
      respond(await next(), nullText, [call("delegate_task", { tasks: ["WATCH_PRIVADO_AVULSO"] })]);
      respond(await next());
    }
    respond(await next(), nullText, [
      call("run_workflow", { spec: workflowSpec(file) }, privateText + "launch"),
    ]);
    const a = await next();
    const b = await next();
    const [leaf, continuation] = a.raw.includes('"stream":true') ? [a, b] : [b, a];
    const { run_id: runId } = valueFrom(toolOutput(continuation, "launch")) as { run_id: string };
    expect(runId).toEqual(expect.any(String));
    const { page } = await until(
      () => monitor.read(),
      ({ page }) =>
        starts(page, "workflow").some((event) => typeof event.childSession === "string"),
    );
    const rootTask = root(page, "assigned");
    expect(starts(page, "direct")).toHaveLength(combined ? 1 : 0);
    expect(starts(page, "workflow")).toHaveLength(2);
    const flowLeaf = starts(page, "workflow").find((event) => event.agent !== null);
    expect(flowLeaf).toMatchObject({
      attempt: 0,
      session: rootTask.session,
      parent: rootTask.agent,
    });
    expect(flowLeaf?.childSession).not.toBe(rootTask.session);
    respond(continuation, nullText, [
      call("workflow_status", { run_id: runId, wait: true }, privateText + "status"),
    ]);
    respond(leaf);
    const finalRequest = await next();
    const status = valueFrom(toolOutput(finalRequest, "status"));
    expect(status).toMatchObject({ status: "complete" });
    respond(finalRequest);
    const result = await parent.done;
    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain("watch:");
    const final = (await monitor.read({ session: rootTask.session, limit: 512 })).page;
    const actions = toolEvents(final, "started", "read_file");
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ relation: "workflow", agent: null, run: flowLeaf?.run });
    expect(toolEvents(final, "completed", "read_file")[0]).toMatchObject({
      call: actions[0]?.call,
    });
    expect(toolEvents(final, "started", "run_workflow")).toHaveLength(1);
    expect(taskEvents(final, "completed").some((event) => event.run === flowLeaf?.run)).toBe(true);
    expect(finalRequest.raw).toContain("WATCH_PRIVADO_ARQUIVO_RESULTADO");
    expect(JSON.stringify(final)).not.toContain(runId);
    noDuplicates(final);
  },
  14_000,
);

function database() {
  return new Database(join(home, "state.db"), { readonly: true, fileMustExist: true });
}

function recorded() {
  const db = database();
  try {
    const events = db
      .prepare("SELECT payload FROM activity_events ORDER BY position")
      .pluck()
      .all();
    const state = db.prepare("SELECT payload FROM activity_state").pluck().all();
    const serialized = events.concat(state).join("").toLowerCase();
    expect(serialized).not.toMatch(/watch_privado|\u202e/iu);
    expect(serialized).not.toContain("\x1b");
    const bytes = db
      .prepare("SELECT coalesce(sum(bytes), 0) FROM activity_events")
      .pluck()
      .get() as number;
    const session = db
      .prepare("SELECT input_tokens, output_tokens, api_call_count, end_reason FROM sessions")
      .all();
    const history = db.prepare("SELECT role, content FROM messages ORDER BY id").all();
    const delivery = db.prepare("SELECT count(*) FROM chat_effects").pluck().get();
    return { bytes, session, history, delivery, disk: statSync(join(home, "state.db")).size };
  } finally {
    db.close();
  }
}

function callPhases(page: ActivityPage | null, callId: PublicActivity["call"]) {
  return events(page)
    .filter((event) => event.subject === "tool" && event.call === callId)
    .map((event) => event.phase);
}

it("compara uso, histórico e efeitos com e sem observação, incluindo leitura tardia e encerrada", async () => {
  const base = home;
  const profiles = ["desabilitada", "sem_leitor", "dois_leitores"] as const;
  const sizes = [];
  const outputs = [];
  for (const profile of profiles) {
    home = mkdtempSync(join(base, profile));
    const mcp = mcpFixture();
    const authorized = join(home, "WATCH_PRIVADO_ENTREGA");
    const fake = await provider();
    const start = Date.now();
    const parent = launchChat(fake.url, privateText, profile !== "desabilitada", []);
    const first = await requestAt(fake, 0);
    const firstReader = profile === "dois_leitores" ? reader() : undefined;
    respond(first, nullText, [
      call(mcp.name, { value: "WATCH_PRIVADO_MCP_\u202e\x1b[2J", fail: true }, privateText + "mcp"),
      call(
        "terminal",
        { command: "printf 'sudo WATCH_PRIVADO_AUTORIZACAO'" },
        privateText + "deny",
      ),
      call("write_file", { path: authorized, content: privateText }, privateText + "write"),
      call("read_file", { path: join(home, "WATCH_PRIVADO_INEXISTENTE") }, privateText + "failure"),
    ]);
    expect(await until(() => existsSync(mcp.ledger), Boolean)).toBe(true);
    expect(readFileSync(mcp.ledger, "utf8")).toBe("entrada\n");
    const rss = resident(parent.child.pid);
    let lag: number | null = null;
    if (firstReader) {
      const late = reader();
      const {
        page: open,
        at,
        rss: readerRss,
      } = await until(
        () => late.read(),
        ({ page }) => toolEvents(page, "started", "mcp").length === 1,
      );
      expect(readerRss).toBeGreaterThan(0);
      const tool = toolEvents(open, "started", "mcp")[0];
      if (!open || !tool) throw new Error("falta início do MCP");
      lag = at - tool.occurredAtMs;
      expect(lag).toBeLessThan(4_000);
      const snapshot = open.state.find(
        ({ event }) => event.subject === "tool" && event.call === tool.call,
      );
      expect(snapshot).toMatchObject({ status: "open", startedAtMs: tool.occurredAtMs });
      expect(at).toBeGreaterThanOrEqual(tool.occurredAtMs);
      expect(callPhases(open, tool.call)).toEqual(["evaluating", "admitted", "started"]);
      const original = (await firstReader.read()).page;
      expect(toolEvents(original, "started", "mcp")).toEqual([tool]);
      firstReader.child.kill("SIGKILL");
      mcp.release();
      await requestAt(fake, 1);
      const after = await until(
        () => late.read({ cursor: open.cursor }),
        ({ page }) => toolEvents(page, "failed", "mcp").length === 1,
      );
      expect(toolEvents(after.page, "failed", "mcp")[0]).toMatchObject({ call: tool.call });
      noDuplicates(after.page);
      const all = (await late.read()).page;
      const refusal = toolEvents(all, "refused", "terminal")[0];
      if (!refusal) throw new Error("falta recusa do terminal");
      expect(callPhases(all, refusal.call)).toEqual(["evaluating", "admitted", "refused"]);
      expect(toolEvents(all, "failed", "read_file")).toHaveLength(1);
      expect(toolEvents(all, "completed", "write_file")).toHaveLength(1);
    } else {
      mcp.release();
    }
    const second = await requestAt(fake, 1);
    expect(second.raw).toContain("WATCH_PRIVADO_MCP_");
    expect(toolOutput(second, "deny")).toContain("refused");
    expect(toolOutput(second, "failure")).toContain("file not found");
    expect(readFileSync(authorized, "utf8")).toBe(privateText);
    respond(second);
    const result = await parent.done;
    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain("watch:");
    expect(readFileSync(mcp.ledger, "utf8")).toBe("entrada\nsaída\n");
    expect(fake.requests).toHaveLength(2);
    const { bytes, disk, history, ...persisted } = recorded();
    sizes.push({
      mode: profile,
      observerLagMs: lag,
      runtimeMs: Date.now() - start,
      rss,
      bytes,
      disk,
    });
    // Preserve o efeito e o histórico, normalizando só o caminho temporário do teste.
    outputs.push({ ...persisted, history: JSON.stringify(history).replaceAll(home, "~") });
  }
  expect(outputs[0]).toEqual(outputs[1]);
  expect(outputs[1]).toEqual(outputs[2]);
  expect(sizes.map((sample) => sample.bytes > 0)).toEqual([false, true, true]);
  expect(sizes.every((sample) => sample.rss > 0 && sample.disk > 0)).toBe(true);
  const report = process.env.LOHRA_WATCH_PROOF_FILE;
  if (report) writeFileSync(report, JSON.stringify(sizes, null, 2) + "\n");
}, 28_000);

it("sinaliza perda após morte do produtor sem confirmar resultado ou reenviar", async () => {
  const monitor = reader();
  const fake = await provider();
  const parent = chat(fake.url, privateText);
  await requestAt(fake, 0);
  const { page } = await until(
    () => monitor.read(),
    ({ page }) => !!page?.state.some(({ event }) => event.subject === "provider"),
  );
  const active = page?.state.find(({ event }) => event.subject === "provider");
  expect(active).toMatchObject({ status: "open", event: { phase: "waiting" } });
  parent.child.kill("SIGKILL");
  expect((await parent.done).signal).toBe("SIGKILL");

  // Avance apenas o relógio do leitor até depois do prazo do escritor.
  const expired = (await monitor.read({ time: Date.now() + 16_000 })).page;
  expect(expired?.state.find(({ event }) => event.subject === "provider")).toMatchObject({
    status: "no_signal",
    event: { phase: "waiting" },
  });
  expect(taskEvents(expired, "completed")).toHaveLength(0);
  expect(fake.requests).toHaveLength(1);
  expect(recorded().delivery).toBe(1);
}, 10_000);

it("encerra a origem de observação se o registro estiver ocupado e conserva a ação", async () => {
  const mcp = mcpFixture();
  const monitor = reader();
  const fake = await provider();
  const parent = chat(fake.url, privateText);
  respond(await requestAt(fake, 0), nullText, [
    call(mcp.name, { value: "WATCH_PRIVADO_MCP" }, privateText + "mcp"),
  ]);
  expect(await until(() => existsSync(mcp.ledger), Boolean)).toBe(true);
  const live = await until(
    () => monitor.read(),
    ({ page }) => toolEvents(page, "started", "mcp").length === 1,
  );
  const lock = new Database(join(home, "state.db"), { fileMustExist: true });
  lock.exec("BEGIN IMMEDIATE");
  try {
    // O pulso do escritor tenta renovar em até 5 s, com timeout de zero.
    await pause(5_350);
  } finally {
    lock.exec("ROLLBACK");
    lock.close();
  }
  mcp.release();
  const next = await requestAt(fake, 1);
  expect(toolOutput(next, "mcp")).toContain("WATCH_PRIVADO_MCP");
  respond(next);
  const result = await parent.done;
  expect(result.code).toBe(0);
  expect(result.stderr).toContain("watch: observação indisponível (storage)");
  expect(result.stderr).not.toContain("WATCH_PRIVADO_");
  const page = (await monitor.read()).page;
  expect(
    page?.state.find(({ event }) => event.subject === "tool" && event.tool === "mcp"),
  ).toMatchObject({
    status: "no_signal",
    event: { phase: "started" },
  });
  expect(toolEvents(page, "started", "mcp")).toEqual(toolEvents(live.page, "started", "mcp"));
  expect(readFileSync(mcp.ledger, "utf8")).toBe("entrada\nsaída\n");
  expect(fake.requests).toHaveLength(2);
}, 15_000);

it("mantém o estado lógico quando a admissão e o envio só são conhecidos fora do registro", async () => {
  const monitor = reader();
  const fake = await provider();
  const child = fork("tests/fixtures/lohra-watch/admissao.ts", [fake.url], {
    execArgv: ["--import", "tsx"],
    env: { PATH: process.env.PATH, LOHRA_HOME: home },
  });
  const done = track(child);
  expect((await once(child, "message"))[0]).toBe("aguardando admissão local");
  const pending = await until(
    () => monitor.read(),
    ({ page }) => !!page?.state.some(({ event }) => event.subject === "provider"),
  );
  const waiting = pending.page?.state.find(({ event }) => event.subject === "provider");
  expect(waiting).toMatchObject({ event: { phase: "waiting", waitingFor: "provider" } });
  expect(fake.requests).toHaveLength(0);
  child.send("liberar");
  respond(await requestAt(fake, 0));
  expect(await done).toMatchObject({ code: 0 });
  const after = (await monitor.read()).page;
  const logical = events(after).filter((event) => event.subject === "provider");
  expect(logical.map((event) => event.phase)).toEqual(["started", "waiting", "completed"]);
  expect(new Set(logical.map((event) => event.call)).size).toBe(1);
  expect(fake.requests).toHaveLength(1);
}, 10_000);

it("isola sessões concorrentes do gateway e preserva os IDs reiniciados do protocolo", async () => {
  const fake = await provider();
  const monitor = reader();
  const producer = producerProcess(
    ["dashboard", "--provider", "openrouter", "--port", "0", "--host", "127.0.0.1"],
    fake.url,
  );
  const socket = await until(
    () =>
      /WebSocket:\s+(ws:\/\/127\.0\.0\.1:\d+\/api\/ws\?token=\S+)/u.exec(producer.stderr())?.[1],
    (value) => value !== undefined,
  );
  if (!socket) throw new Error("gateway controlado não iniciou");
  const open = () =>
    webSession(
      socket,
      (cleanup) => {
        resources.push(cleanup);
      },
      until,
    );
  const [a, b] = await Promise.all([open(), open()]);
  a.submit(privateText + " sessão A");
  await requestAt(fake, 0);
  const first = await until(
    () => monitor.read(),
    ({ page }) => taskEvents(page, "assigned").length === 1,
  );
  const rootA = root(first.page, "assigned");
  b.submit(privateText + " sessão B");
  await requestAt(fake, 1);
  const concurrent = await until(
    () => monitor.read(),
    ({ page }) => starts(page, "root").length === 2,
  );
  const rootB = starts(concurrent.page, "root").find((event) => event.session !== rootA.session);
  if (!rootB || typeof rootB.session !== "string") throw new Error("falta a segunda raiz");
  expect(rootB.profile).toBe(rootA.profile);
  expect(rootA.session).not.toBe(a.session);
  expect(rootB.session).not.toBe(b.session);
  for (const [index, session] of [
    [0, a],
    [1, b],
    [4, a],
  ] as const) {
    if (index === 4) session.submit(privateText + " próxima tarefa");
    respond(await requestAt(fake, index), nullText, [
      call("read_file", { path: join(home, "WATCH_PRIVADO_INEXISTENTE") }),
    ]);
    const completionIndex = index === 4 ? 5 : index + 2;
    respond(await requestAt(fake, completionIndex));
    const count = index === 4 ? 2 : 1;
    expect(await until(session.completed, (value) => value === count)).toBe(count);
  }
  for (const [rootId, session, count] of [
    [rootA.session, a, 2],
    [rootB.session, b, 1],
  ] as const) {
    const observed = await until(
      () => monitor.read({ session: rootId }),
      ({ page }) => taskEvents(page, "completed").length === count,
    );
    const starts = toolEvents(observed.page, "started", "read_file");
    expect(starts).toHaveLength(count);
    expect(new Set(starts.map((event) => event.call)).size).toBe(count);
    expect(new Set(events(observed.page).map((event) => event.session))).toEqual(new Set([rootId]));
    const frames = session.frames.filter((frame) => frame.params?.type === "tool.start");
    expect(frames.map((frame) => frame.params?.payload?.tool_id)).toEqual(
      Array(count).fill("tool_1"),
    );
    noDuplicates(observed.page);
  }
  producer.child.kill("SIGTERM");
  expect((await producer.done).code).toBe(0);
  expect(fake.requests).toHaveLength(6);
}, 18_000);

it("mantém a identidade de um workflow retomado em outro processo e turno", async () => {
  const fake = await provider();
  const monitor = reader();
  const initial = chat(fake.url, privateText);
  respond(await requestAt(fake, 0), nullText, [
    call(
      "run_workflow",
      {
        spec: {
          meta: { name: "WATCH_PRIVADO_CHECKPOINT" },
          nodes: [{ id: "pergunta", type: "checkpoint", prompt: privateText }],
        },
      },
      privateText + "launch",
    ),
  ]);
  const continuation = await requestAt(fake, 1);
  const { run_id: runId } = valueFrom(toolOutput(continuation, "launch")) as { run_id: string };
  respond(continuation, nullText, [
    call("workflow_status", { run_id: runId, wait: true }, privateText + "status"),
  ]);
  const paused = await requestAt(fake, 2);
  expect(valueFrom(toolOutput(paused, "status"))).toMatchObject({ status: "paused" });
  respond(paused);
  const firstResult = await initial.done;
  expect(firstResult.code).toBe(0);
  const { session_id: session } = valueFrom(firstResult.stdout) as { session_id: string };
  const before = (await monitor.read()).page;
  const rootTask = root(before, "assigned");
  const pausedFlow = taskEvents(before, "paused").find((event) => event.relation === "workflow");
  if (!pausedFlow) throw new Error("pausa do workflow ausente");
  expect(pausedFlow).toMatchObject({ attempt: 1, session: rootTask.session });

  const resumed = chat(fake.url, privateText + " resposta humana", "--session", session);
  respond(await requestAt(fake, 3), nullText, [
    call(
      "run_workflow",
      { resume_run_id: runId, checkpoint_answers: { pergunta: "sim" } },
      privateText + "launch",
    ),
  ]);
  respond(await requestAt(fake, 4), nullText, [
    call("workflow_status", { run_id: runId, wait: true }, privateText + "status"),
  ]);
  const ended = await requestAt(fake, 5);
  expect(valueFrom(toolOutput(ended, "status"))).toMatchObject({ status: "complete" });
  respond(ended);
  expect((await resumed.done).code).toBe(0);
  const after = (await monitor.read({ session: rootTask.session })).page;
  const resumedFlow = taskEvents(after, "resumed").find((event) => event.relation === "workflow");
  if (!resumedFlow) throw new Error("retomada do workflow ausente");
  expect(resumedFlow).toMatchObject({ run: pausedFlow.run, task: pausedFlow.task, attempt: 2 });
  expect(resumedFlow.segment).not.toBe(pausedFlow.segment);
  expect(resumedFlow.turn).not.toBe(pausedFlow.turn);
  expect(resumedFlow.origin).not.toBe(pausedFlow.origin);
  expect(JSON.stringify(after)).not.toContain(runId);
  expect(
    taskEvents(after, "completed").some((event) => event.segment === resumedFlow.segment),
  ).toBe(true);
  noDuplicates(after);
}, 16_000);
