import {
  existsSync,
  linkSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ClientPool } from "../src/agent/client-pool.js";
import type { ModelRequest } from "../src/conversation/index.js";
import { createChildRunner } from "../src/orchestration/child-runner.js";
import { bindChildSession } from "../src/orchestration/child-session.js";
import { OrchestrationCore, type CollectResult } from "../src/orchestration/core.js";
import { NonClosingTransport } from "../src/orchestration/non-closing-transport.js";
import { getProviderProfile } from "../src/providers/index.js";
import { openStateDatabase, SessionRepository } from "../src/state/index.js";
import { readFileTool, writeFileTool } from "../src/tools/filesystem.js";
import {
  ChatCompletionsClient,
  ChatCompletionsTransport,
  type HttpResponseData,
  type NormalizedResponse,
} from "../src/transports/index.js";
import { OrchestrationChildRuntime } from "../src/workflow/orchestration-runtime.js";
import { productionOwnershipStore } from "../src/workflow/ownership-store.js";
import { WorkflowService } from "../src/workflow/service.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()?.();
});

function at<T>(rows: T[], index: number): T {
  const value = rows[index];
  if (value === undefined) throw new Error("faltou item");
  return value;
}
const args = {
  a: [{ id: 7, grupo: "privado" }],
  b: [{ id: 9, grupo: "privado" }],
};
const result = (node: string) => JSON.stringify({ grupos: { privado: [node === "a" ? 7 : 9] } });
const schema = { type: "object", required: ["grupos"], properties: { grupos: { type: "object" } } };
type Scenario =
  | "ok"
  | "troca"
  | "resposta"
  | "destino"
  | "ausente"
  | "texto"
  | "alterado"
  | "substituido"
  | "antes do retorno"
  | "cancelado"
  | "falhou"
  | "sem custo"
  | "custo parcial anterior"
  | "nova tentativa"
  | "corrigiu"
  | "resposta antiga"
  | "tardia"
  | "terminal"
  | "campo repetido"
  | "na segunda leitura"
  | "pai"
  | "falso";
type Row = Record<string, unknown>;
interface Snapshot extends Row {
  child_receipts: Row[];
}

function fixture(scenario: Scenario = "ok", names: Record<string, string> = {}) {
  const root = mkdtempSync(join(process.cwd(), ".test-recibo-"));
  const connection = openStateDatabase(join(root, "state.db"));
  const store = productionOwnershipStore(connection.database);
  const calls = { spawns: 0, turns: 0, writes: 0, reads: 0, terminal: 0 };
  const nodes = ["a", "b"];
  const path = (node: string) => join(basename(root), (names[node] ?? node) + ".json");
  const children = nodes.map((node) => ({
    node,
    path: path(node),
    required: true,
    verify: "checks",
  }));
  const checks = nodes.map((node) => ({
    op: "group_ids",
    node,
    input: node,
    id: "id",
    by: "grupo",
    field: "grupos",
  }));
  const spec = {
    meta: { name: "dois-grupos", contracts: { children, checks } },
    nodes: nodes.map((id) => ({ id, type: "agent", prompt: id + "-objetivo-privado", schema })),
  };
  const policy = join(root, "workflow_policy.json");
  writeFileSync(policy, JSON.stringify({ fs_allow: [{ path: root, mode: "rw" }] }));
  cleanup.push(() => {
    connection.close();
    rmSync(root, { force: true, recursive: true });
  });
  function replace() {
    writeFileSync(path("novo"), result("a"));
    renameSync(path("novo"), path("a"));
  }
  const attempts = new Map<string, string>();
  let late: (() => Promise<string>) | undefined;
  function service(session = "sessao-privada") {
    const core = new OrchestrationCore({
      idSource: () => "filho-" + String(++calls.spawns),
      maxParallel: 2,
      maxSubsessions: 8,
      buildSubagentPrompt: () => "teste",
      runChild: async (subId, config) => {
        calls.turns++;
        const retry = attempts.has(subId);
        const node = attempts.get(subId) ?? config.prompt.charAt(0);
        attempts.set(subId, node);
        const other = node === "a" ? "b" : "a";
        const local = node === "a" ? scenario : "ok";
        if (!config.wrapDispatch) throw new Error("faltou sandbox");
        const dispatch = config.wrapDispatch((name, values) => {
          if (name === "terminal") calls.terminal++;
          if (name !== "write_file") throw new Error("ferramenta inesperada");
          calls.writes++;
          if (local === "falso")
            return Promise.resolve(
              JSON.stringify({
                ok: true,
                path: values.path,
                bytes_written: Buffer.byteLength(result(node)),
              }),
            );
          const reply = writeFileTool(values);
          if (local === "antes do retorno") replace();
          return Promise.resolve(reply);
        }, subId);
        const firstAttempt = local === "nova tentativa" && subId === "filho-1";
        if (local === "terminal") await dispatch("terminal", { command: "true" });
        if (local === "pai") {
          writeFileTool({ path: path(node), content: result(node) });
        } else if (local === "tardia") {
          if (!retry)
            late = () => dispatch("write_file", { path: path(node), content: result(node) });
          else await late?.();
        } else if (
          !firstAttempt &&
          local !== "ausente" &&
          !(retry && local === "resposta antiga")
        ) {
          const content =
            local === "texto"
              ? "um texto livre"
              : local === "campo repetido"
                ? '{"grupos":{},"grupos":{"privado":[7]}}'
                : result(local === "troca" ? other : node);
          await dispatch("write_file", { path: path(local === "destino" ? other : node), content });
        }
        if (local === "alterado") writeFileSync(path(node), "modificado");
        if (local === "substituido") replace();
        const invalid =
          !retry &&
          ["resposta antiga", "tardia", "corrigiu", "custo parcial anterior"].includes(local);
        return {
          status: local === "cancelado" ? "interrupted" : local === "falhou" ? "error" : "complete",
          output:
            local === "nova tentativa"
              ? firstAttempt
                ? retry
                  ? '""'
                  : "inválido"
                : '"ok"'
              : invalid
                ? "{}"
                : result(local === "resposta" ? other : node),
          tokensIn: 22,
          tokensOut: 8,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          usageUncertain:
            local === "sem custo" ||
            ((local === "custo parcial anterior" || firstAttempt) && !retry),
          model: "m",
          provider: "p",
          errorKind: null,
          retryAfter: null,
        } satisfies CollectResult;
      },
    });
    const runtime = new OrchestrationChildRuntime(core, (name, values) => {
      if (name !== "read_file") throw new Error("somente leitura");
      calls.reads++;
      if (scenario === "na segunda leitura" && calls.reads === 2) replace();
      return Promise.resolve(readFileTool(values));
    });
    bindChildSession(core, session);
    return new WorkflowService({ runtime, store, homeRoot: root });
  }
  function snapshot(run: string): Snapshot {
    return JSON.parse(String(store.repository.getRunState(run)?.pause_payload_json)) as Snapshot;
  }
  function replaceSnapshot(run: string, value: Snapshot) {
    connection.database
      .prepare("UPDATE workflow_run_state SET pause_payload_json = ? WHERE run_id = ?")
      .run(JSON.stringify(value), run);
  }
  const start = async () => {
    const view = await service().runAndWait(spec, args);
    if ("error" in view) throw new Error(String(view.error));
    return { view, run: String(view.run_id) };
  };
  return {
    start,
    service,
    snapshot,
    replaceSnapshot,
    policy,
    children,
    checks,
    spec,
    calls,
    path,
    root,
    connection,
    store,
  };
}

describe("recibo do filho em workflow local (#1279)", () => {
  it("distingue os dois produtores com a ordem das obrigações invertida e sem monitor", async () => {
    const h = fixture();
    h.children.reverse();
    const { run, view } = await h.start();
    expect(view).toMatchObject({
      status: "complete",
      delivery_status: "validated",
      tokens_in: 44,
      tokens_out: 16,
    });
    const receipts = h.snapshot(run).child_receipts;
    expect(receipts).toMatchObject([
      { node: "b", required: true, status: "validated", cost: "measured", sub_id: "filho-2" },
      { node: "a", required: true, status: "validated", cost: "measured", sub_id: "filho-1" },
    ]);
    expect(view.child_receipts).toEqual(receipts);
    expect(await h.service().status(run)).toMatchObject({ child_receipts: receipts });
    expect(JSON.stringify(receipts)).not.toMatch(/privad|\.json|grupos/u);
    expect(h.calls).toEqual({ spawns: 2, turns: 2, writes: 2, reads: 2, terminal: 0 });
  });

  it.each([
    ["troca", "failed"],
    ["resposta", "failed"],
    ["destino", "missing"],
    ["ausente", "missing"],
    ["alterado", "failed"],
    ["substituido", "failed"],
    ["antes do retorno", "failed"],
    ["cancelado", "cancelled"],
    ["falhou", "failed"],
    ["falso", "missing"],
    ["texto", "failed"],
    ["resposta antiga", "missing"],
    ["tardia", "missing"],
    ["pai", "missing"],
    ["campo repetido", "failed"],
    ["na segunda leitura", "failed"],
  ] as const)("não aceita %s como entrega válida", async (scenario, status) => {
    const h = fixture(scenario);
    writeFileSync(h.path("a"), result("a"));
    const { run, view } = await h.start();
    expect(view).toMatchObject({ status: "failed", delivery_status: "failed" });
    expect(h.snapshot(run).child_receipts).toMatchObject([
      { node: "a", status },
      { node: "b", status: "validated" },
    ]);
    expect(h.calls.spawns).toBe(2);
    expect(h.calls.reads).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(view.faults)).not.toContain("privado");
  });

  it.each(["terminal", "sem custo", "corrigiu"] as const)(
    "conserva controle de %s",
    async (scenario) => {
      const h = fixture(scenario);
      const { view } = await h.start();
      expect(view).toMatchObject({
        delivery_status: "validated",
        child_receipts: [
          {
            node: "a",
            cost: scenario === "sem custo" ? "unknown" : "measured",
            turn: scenario === "corrigiu" ? 2 : 1,
          },
          { node: "b", cost: "measured" },
        ],
      });
      expect(h.calls.terminal).toBe(0);
      expect(h.calls.turns).toBe(scenario === "corrigiu" ? 3 : 2);
    },
  );

  it("não promove o uso incerto do primeiro turno após uma correção medida", async () => {
    const h = fixture("custo parcial anterior");
    const { run, view } = await h.start();
    expect(view).toMatchObject({ tokens_in: 66, tokens_out: 24 });
    expect(h.snapshot(run).child_receipts).toMatchObject([
      { status: "validated", turn: 2, cost: "unknown" },
      { status: "validated", turn: 1, cost: "measured" },
    ]);
  });

  it("separa o custo da nova tentativa do turno incerto que exigiu correção", async () => {
    const h = fixture("nova tentativa");
    const children = [{ node: "a", path: h.path("a"), required: true, verify: "text" }];
    const spec = {
      meta: { name: "novo-filho", contracts: { children } },
      nodes: [{ id: "a", type: "agent", prompt: "a", schema: { type: "string" }, retries: 1 }],
    };
    const view = await h.service().runAndWait(spec, {});
    expect(h.calls).toMatchObject({ spawns: 2, turns: 3, writes: 1, reads: 1 });
    expect(view).toMatchObject({
      delivery_status: "validated",
      tokens_in: 66,
      tokens_out: 24,
      child_receipts: [{ sub_id: "filho-2", attempt: 2, turn: 1, cost: "measured" }],
    });
  });

  it("informa a prova opcional ausente sem atestar essa obrigação", async () => {
    const h = fixture("ausente");
    at(h.children, 0).required = false;
    const { view } = await h.start();
    expect(view).toMatchObject({
      delivery_status: "validated",
      child_receipts: [{ status: "missing", required: false }, { status: "validated" }],
    });
    expect(h.calls).toMatchObject({ writes: 1, reads: 1 });
  });

  it("só interpreta o arquivo como JSON sob declaração explícita", async () => {
    const h = fixture("texto");
    at(h.children, 0).verify = "text";
    expect((await h.start()).view).toMatchObject({ delivery_status: "validated" });
  });

  it.each(["link", "hardlink", "literal", "caixa", "sem permissão", "irmão", "critério"] as const)(
    "recusa %s antes de criar um filho",
    async (mode) => {
      const h = fixture();
      const first = at(h.children, 0);
      const second = at(h.children, 1);
      if (mode === "sem permissão") writeFileSync(h.policy, "{}");
      if (mode === "literal") second.path = first.path;
      if (mode === "caixa") second.path = first.path.toUpperCase();
      if (mode === "irmão") second.node = first.node;
      if (mode === "critério") h.checks.pop();
      if (mode === "link" || mode === "hardlink") {
        writeFileSync(first.path, "original");
        if (mode === "link") symlinkSync(basename(first.path), second.path);
        else linkSync(first.path, second.path);
      }
      expect((await h.start()).view).toMatchObject({ delivery_status: "failed" });
      expect(h.calls).toMatchObject({ spawns: 0, turns: 0, reads: 0, writes: 0 });
    },
  );

  it.each([
    [0xd800, "b"],
    [0xdfff, "b"],
    [0xdbff, "�"],
    [0xdc00, "�"],
  ] as const)(
    "recusa substituto UTF-16 isolado %i com vizinho %s antes do despacho",
    async (code, b) => {
      const h = fixture("ok", { a: String.fromCharCode(code), b });
      expect((await h.start()).view).toMatchObject({ delivery_status: "failed" });
      expect(h.calls).toMatchObject({ spawns: 0, turns: 0, reads: 0, writes: 0 });
    },
  );

  it("admite pares válidos, acentos e o próprio caractere de substituição", async () => {
    const h = fixture("ok", { a: "ação🌱", b: "�" });
    expect((await h.start()).view).toMatchObject({ delivery_status: "validated" });
    expect(h.calls).toMatchObject({ spawns: 2, writes: 2, reads: 2 });
  });

  it("relê os dois arquivos na reutilização e conserva a origem e o custo anterior", async () => {
    const h = fixture();
    const { run } = await h.start();
    const first = h.snapshot(run).child_receipts;
    const again = await h.service().runAndWait(null, {}, { resumeRunId: run });
    expect(again).toMatchObject({ delivery_status: "validated" });
    const current = h.snapshot(run).child_receipts;
    expect(current).toMatchObject(
      first.map(({ sub_id }) => ({ sub_id, cost: "reused", status: "validated" })),
    );
    expect(h.calls).toMatchObject({ spawns: 2, turns: 2, writes: 2, reads: 4 });
    expect(existsSync(h.path("a"))).toBe(true);
    expect(await h.service().status(run)).toMatchObject({ tokens_spent_total: 60 });
  });

  it.each([
    "outro run",
    "outro segmento",
    "repetido",
    "faltante",
    "adulterado",
    "sessão",
    "material",
    "regra",
    "versão",
  ] as const)("não repete a escrita nem aceita recibo de %s", async (mode) => {
    const h = fixture();
    const { run } = await h.start();
    const snapshot = h.snapshot(run);
    const receipts = snapshot.child_receipts;
    if (mode === "outro run") {
      const other = await h.start();
      // O arquivo vigente pertence ao outro run.
      snapshot.child_receipts = h.snapshot(other.run).child_receipts;
    }
    if (mode === "outro segmento") {
      const next = await h.service().runAndWait(null, {}, { resumeRunId: run });
      expect(next).toMatchObject({ delivery_status: "validated" });
    }
    if (mode === "repetido") receipts[1] = at(receipts, 0);
    if (mode === "faltante") receipts.pop();
    if (mode === "adulterado") at(receipts, 0).turn = 123;
    if (mode === "regra") h.checks.reverse();
    if (mode === "versão") {
      writeFileSync(h.path("novo"), result("a"));
      renameSync(h.path("novo"), h.path("a"));
    }
    h.replaceSnapshot(run, snapshot);
    if (["outro run", "outro segmento", "repetido", "faltante", "adulterado"].includes(mode))
      expect(await h.service().status(run)).toMatchObject({ delivery_status: "unverified" });
    const before = { ...h.calls };
    const material =
      mode === "material" ? { ...args, a: [{ ...at(args.a, 0), extra: "alterado" }] } : {};
    const replay = await h
      .service(mode === "sessão" ? "outro" : undefined)
      .runAndWait(mode === "regra" ? h.spec : null, material, { resumeRunId: run });
    expect(replay).toMatchObject({ delivery_status: "failed" });
    expect(h.calls.spawns).toBe(before.spawns);
    expect(h.calls.writes).toBe(before.writes);
  });
});

it("revalida a gravação de antes da pausa, sem dar aceite enquanto falta leitura", async () => {
  const h = fixture();
  const spec = {
    ...h.spec,
    nodes: [...h.spec.nodes, { id: "cp", type: "checkpoint", prompt: "prosseguir?" }],
  };
  const pause = await h.service().runAndWait(spec, args);
  if ("error" in pause) throw new Error(String(pause.error));
  expect(pause).toMatchObject({ status: "paused", delivery_status: "unverified" });
  expect(h.calls).toMatchObject({ spawns: 2, writes: 2, reads: 0 });
  const finish = await h
    .service()
    .runAndWait(null, {}, { resumeRunId: String(pause.run_id), checkpointAnswers: { cp: "sim" } });
  expect(finish).toMatchObject({ status: "complete", delivery_status: "validated" });
  expect(h.calls).toMatchObject({ spawns: 2, writes: 2, reads: 2 });
});

it("conserva a atribuição quando as duas escritas reais terminam em ordem inversa", async () => {
  const h = fixture();
  let count = 0;
  const reached: string[] = [];
  let release!: () => void;
  const first = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runtime = new OrchestrationChildRuntime(
    new OrchestrationCore({
      idSource: () => "sub-" + String(++count),
      maxSubsessions: 2,
      maxParallel: 2,
      buildSubagentPrompt: () => "",
      runChild: async (subId, config) => {
        if (!config.wrapDispatch) throw new Error("faltou sandbox");
        const dispatch = config.wrapDispatch(async (_name, values) => {
          const envelope = writeFileTool(values);
          if (config.prompt === "a") await first;
          reached.push(subId);
          return envelope;
        }, subId);
        await dispatch("write_file", {
          path: h.path(config.prompt),
          content: result(config.prompt),
        });
        return {
          status: "complete",
          output: "ok",
          tokensIn: 0,
          tokensOut: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          model: "m",
          provider: "p",
          errorKind: null,
          retryAfter: null,
        };
      },
    }),
  );
  const sandbox = runtime.installLeafSandbox({ runId: "run", fence: 1, wrap: (base) => base });
  const spawn = (node: string) =>
    runtime.spawn({
      prompt: node,
      causalContext: {
        runId: "run",
        segmentId: "seg",
        nodePath: [node],
        cellId: node,
        role: "agent",
        attempt: 0,
        turn: 0,
      },
      delivery: { path: h.path(node), nonce: node },
    });
  try {
    const a = spawn("a");
    const b = spawn("b");
    const wait = { wait: true, timeoutSeconds: 2 };
    const second = await runtime.collect(b, wait);
    expect(second.deliveryWrite).toMatchObject({ subId: b, nonce: "b", turn: 1 });
    release();
    const earlier = await runtime.collect(a, wait);
    expect(earlier.deliveryWrite).toMatchObject({ subId: a, nonce: "a", turn: 1 });
    expect(reached).toEqual([b, a]);
    expect((await runtime.collect(b, wait)).deliveryWrite).toEqual(second.deliveryWrite);
    expect(earlier.deliveryWrite?.physical).not.toBe(second.deliveryWrite?.physical);
  } finally {
    release();
    sandbox.dispose();
  }
});

type Reading = "medido" | "zero" | "ausente";

function streamFrame(
  answer: string | { path: string; content: string },
  reading: Reading,
  truncated = false,
): HttpResponseData {
  const frames: unknown[] = [];
  if (typeof answer === "string") {
    const finish_reason = truncated ? "length" : "stop";
    frames.push({ choices: [{ delta: { content: answer }, finish_reason }] });
  } else {
    const call = { name: "write_file", arguments: JSON.stringify(answer) };
    const delta = { tool_calls: [{ index: 0, id: "escrita", function: call }] };
    frames.push({ choices: [{ delta, finish_reason: null }] });
    frames.push({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
  }
  if (reading !== "ausente")
    frames.push({
      choices: [],
      usage: {
        prompt_tokens: reading === "zero" ? 0 : 11,
        completion_tokens: reading === "zero" ? 0 : 4,
      },
    });
  return {
    status: 200,
    headers: new Headers({ "content-type": "text/event-stream" }),
    body: new TextEncoder().encode(
      frames.map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join(""),
    ),
  };
}

function streamedChild(h: ReturnType<typeof fixture>, responses: HttpResponseData[]) {
  const profile = getProviderProfile("openai");
  if (!profile) throw new Error("faltou perfil");
  const sessions = new SessionRepository(
    h.connection.database,
    () => 1000,
    h.connection.ftsEnabled,
  );
  sessions.createSession({ id: "pai", source: "gateway" });
  let posts = 0;
  const client = new ChatCompletionsClient({
    baseUrl: "http://local.invalid/v1",
    apiKey: "lohra-local",
    transport: new ChatCompletionsTransport(),
    http: {
      post: () => Promise.resolve(at(responses, posts++)),
    },
  });
  const runner = createChildRunner({
    sessions,
    parentSessionId: "pai",
    clientPool: new ClientPool(profile, client, { home: h.root, environment: {} }),
    baseDispatch: (_name, values) => Promise.resolve(writeFileTool(values)),
    parentToolDefinitions: [
      { type: "function", function: { name: "write_file", description: "", parameters: {} } },
    ],
    defaultModel: "teste",
    cwd: process.cwd(),
    idSource: () => "teste",
    clock: () => 1000,
    childMaxIterations: 5,
  });
  return { runner, sessions, posts: () => posts };
}

describe("medição das chamadas do filho sem monitor (#1279)", () => {
  it.each([
    ["ausente", "medido", "unknown", 3],
    ["medido", "ausente", "unknown", 3],
    ["ausente", "ausente", "unknown", 2],
    ["medido", "zero", "measured", 3],
    ["zero", "zero", "measured", 2],
    ["medido", "medido", "measured", 4],
  ] as const)("atribui o custo com uso inicial %s e final %s", async (first, last, cost, count) => {
    const h = fixture();
    const child = streamedChild(h, [
      streamFrame({ path: h.path("a"), content: result("a") }, first),
      streamFrame(result("a"), last),
      streamFrame({ path: h.path("b"), content: result("b") }, "medido"),
      streamFrame(result("b"), "medido"),
    ]);
    let id = 0;
    const core = bindChildSession(
      new OrchestrationCore({
        idSource: () => "filho-" + String(++id),
        maxParallel: 2,
        maxSubsessions: 2,
        buildSubagentPrompt: () => "teste",
        runChild: child.runner,
      }),
      "pai",
    );
    const runtime = new OrchestrationChildRuntime(core, (_name, values) =>
      Promise.resolve(readFileTool(values)),
    );
    const service = new WorkflowService({ runtime, store: h.store, homeRoot: h.root });
    const view = await service.runAndWait(h.spec, args);
    expect(child.posts()).toBe(4);
    expect(view).toMatchObject({
      delivery_status: "validated",
      tokens_in: count * 11,
      tokens_out: count * 4,
      child_receipts: [
        { node: "a", cost, status: "validated" },
        { node: "b", cost: "measured", status: "validated" },
      ],
    });
    if ("error" in view) throw new Error(String(view.error));
    expect(h.snapshot(String(view.run_id)).child_receipts).toEqual(view.child_receipts);
  });

  it.each([
    ["medido", "medido", 3],
    ["ausente", "medido", 2],
    ["medido", "ausente", 2],
  ] as const)(
    "inclui o uso do resumo %s e da chamada intermediária %s",
    async (reading, middle, count) => {
      const h = fixture();
      const child = streamedChild(h, [
        streamFrame("síntese", reading),
        streamFrame({ path: h.path("a"), content: "teste" }, middle),
        streamFrame("fim", "medido"),
      ]);
      child.sessions.createSession({
        id: "filho",
        source: "orchestration",
        parentSessionId: "pai",
        systemPrompt: "teste",
        model: "teste",
        cwd: process.cwd(),
      });
      for (let turn = 0; turn < 6; turn++) {
        child.sessions.appendMessage("filho", { role: "user", content: "olá" });
        child.sessions.appendMessage("filho", {
          role: "assistant",
          content: turn === 0 ? "a".repeat(50000) : "ok",
        });
      }
      vi.stubEnv("LOHRA_CONTEXT_WINDOW", "24000");
      cleanup.push(() => vi.unstubAllEnvs());
      const outcome = await child.runner(
        "filho",
        { prompt: "final" },
        "teste",
        () => [],
        new AbortController().signal,
      );
      expect(child.posts()).toBe(3);
      expect(outcome).toMatchObject({
        status: "complete",
        output: "fim",
        usageUncertain: count !== 3,
        tokensIn: 11 * count,
        tokensOut: 4 * count,
      });
      expect(outcome.partial).toBeUndefined();
      expect(child.sessions.getSession("filho")).toMatchObject({
        input_tokens: BigInt(11 * count),
        output_tokens: BigInt(4 * count),
        api_call_count: 3n,
      });
    },
  );

  it.each(["limite", "truncada"] as const)(
    "preserva a falha %s com uma lacuna anterior",
    async (mode) => {
      const h = fixture();
      const op = { path: h.path("a"), content: "teste" };
      const child = streamedChild(h, [
        streamFrame(op, "ausente"),
        streamFrame(mode === "limite" ? op : "fim", "medido", mode === "truncada"),
      ]);
      const outcome = await child.runner(
        "filho",
        { prompt: "teste", maxIterations: 2 },
        "teste",
        () => [],
        new AbortController().signal,
      );
      expect(child.posts()).toBe(2);
      expect(outcome).toMatchObject({
        status: "error",
        errorKind: mode === "limite" ? null : "output_truncated",
        tokensIn: 11,
        tokensOut: 4,
        usageUncertain: true,
      });
      expect(outcome.partial).toBeUndefined();
    },
  );

  it("não consulta getters e mantém a exceção de transporte", async () => {
    const calls: string[] = [];
    const response: NormalizedResponse = {
      content: "ok",
      finishReason: "stop",
      reasoning: null,
      toolCalls: [],
      providerData: null,
      get usage(): null {
        calls.push("usage");
        throw new Error("privado");
      },
    };
    const proxy = new Proxy(response, {
      get: (target, name) => {
        if (name === "then") calls.push("then");
        return Reflect.get(target, name) as unknown;
      },
      getOwnPropertyDescriptor: () => {
        calls.push("proxy");
        throw new Error("privado");
      },
    });
    const error = new Error("falha de transporte");
    const pending = Promise.resolve(proxy);
    const queue = [Promise.resolve(response), pending];
    calls.length = 0;
    const transport = new NonClosingTransport({
      complete: () => queue.shift() ?? Promise.reject(error),
      close: () => {},
    });
    const request = {} as ModelRequest;
    expect(await transport.complete(request)).toBe(response);
    const observed = transport.complete(request);
    expect(await observed).toBe(proxy);
    await expect(transport.complete(request)).rejects.toBe(error);
    expect(calls).toEqual([]);
    expect(observed).toBe(pending);
  });
});
