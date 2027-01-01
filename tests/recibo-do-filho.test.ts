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
import { afterEach, describe, expect, it } from "vitest";

import { bindChildSession } from "../src/orchestration/child-session.js";
import { OrchestrationCore, type CollectResult } from "../src/orchestration/core.js";
import { openStateDatabase } from "../src/state/index.js";
import { readFileTool, writeFileTool } from "../src/tools/filesystem.js";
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
  | "corrigiu"
  | "resposta antiga"
  | "tardia"
  | "terminal"
  | "falso";
type Row = Record<string, unknown>;
interface Snapshot extends Row {
  child_receipts: Row[];
}

function fixture(scenario: Scenario = "ok") {
  const root = mkdtempSync(join(process.cwd(), ".test-recibo-"));
  const connection = openStateDatabase(join(root, "state.db"));
  const store = productionOwnershipStore(connection.database);
  const calls = { spawns: 0, turns: 0, writes: 0, reads: 0, terminal: 0 };
  const nodes = ["a", "b"];
  const path = (node: string) => join(basename(root), node + ".json");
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
        if (local === "terminal") await dispatch("terminal", { command: "true" });
        if (local === "tardia") {
          if (!retry)
            late = () => dispatch("write_file", { path: path(node), content: result(node) });
          else await late?.();
        } else if (local !== "ausente" && !(retry && local === "resposta antiga")) {
          const content =
            local === "texto" ? "um texto livre" : result(local === "troca" ? other : node);
          await dispatch("write_file", { path: path(local === "destino" ? other : node), content });
        }
        if (local === "alterado") writeFileSync(path(node), "modificado");
        if (local === "substituido") replace();
        const invalid = !retry && ["resposta antiga", "tardia", "corrigiu"].includes(local);
        return {
          status: local === "cancelado" ? "interrupted" : local === "falhou" ? "error" : "complete",
          output: invalid ? "{}" : result(local === "resposta" ? other : node),
          tokensIn: 22,
          tokensOut: 8,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          usageUncertain: local === "sem custo",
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
  return { start, service, snapshot, replaceSnapshot, policy, children, checks, spec, calls, path };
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
    if (mode === "repetido") receipts[1] = at(receipts, 0);
    if (mode === "faltante") receipts.pop();
    if (mode === "adulterado") at(receipts, 0).turn = 123;
    if (mode === "regra") at(h.checks, 0).op = "count";
    if (mode === "versão") {
      writeFileSync(h.path("novo"), result("a"));
      renameSync(h.path("novo"), h.path("a"));
    }
    h.replaceSnapshot(run, snapshot);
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
