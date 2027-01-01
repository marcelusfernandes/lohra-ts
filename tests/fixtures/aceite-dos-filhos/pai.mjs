import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { once } from "node:events";
import { OrchestrationCore } from "../../../src/orchestration/core.ts";
import { bindChildSession } from "../../../src/orchestration/child-session.ts";
import { openStateDatabase } from "../../../src/state/index.ts";
import { readFileTool, writeFileTool } from "../../../src/tools/filesystem.ts";
import { WorkflowService } from "../../../src/workflow/service.ts";
import { productionOwnershipStore } from "../../../src/workflow/ownership-store.ts";
import { OrchestrationChildRuntime } from "../../../src/workflow/orchestration-runtime.ts";

const [phase, mode, run, offset] = process.argv.slice(2);
const home = process.cwd();
const con = openStateDatabase(join(home, "state.db"));
if (phase === "abort")
  con.database.exec(`CREATE TEMP TRIGGER stop_confirmation BEFORE INSERT ON workflow_run_spend
  WHEN EXISTS(SELECT 1 FROM workflow_node_cache WHERE node_id='a')
  BEGIN SELECT RAISE(ABORT, 'controle'); END;`);
const store = productionOwnershipStore(con.database, { now: () => 1800000000 + Number(offset) });
const log = (kind, key) => appendFileSync("efeitos", kind + " " + key + "\n");
async function barrier() {
  process.send("barrier");
  await once(process, "message");
}
const args = { a: [{ id: 7, sala: "norte" }], b: [{ id: 9, sala: "sul" }] };
const order = mode === "invertido" ? ["b", "a"] : ["a", "b"];
const last = order[1];
const spec = {
  meta: {
    name: "registros",
    contracts: {
      checks: ["a", "b"].map((node) => ({
        node,
        op: "group_ids",
        field: "grupos",
        input: node,
        id: "id",
        by: "sala",
      })),
      children: ["a", "b"].map((node) => ({
        node,
        path: node + ".json",
        required: !(node === "b" && mode === "opcional"),
        verify: "checks",
      })),
    },
  },
  nodes: order.map((id) => ({
    id,
    type: "agent",
    prompt: id + " pedido privado",
    retries: 0,
    schema: { type: "object", required: ["grupos"], properties: { grupos: { type: "object" } } },
  })),
};
const contract = spec.meta.contracts;
if (mode === "calculado") delete contract.children;
if (phase.startsWith("change-")) {
  const change = phase.slice("change-".length);
  if (change === "dupla" || change === "primeiro" || change === "segundo") {
    for (const i of change === "dupla" ? [0, 1] : [change === "primeiro" ? 0 : 1]) {
      const id = i === 0 ? "c" : "d";
      spec.nodes[i].id = id;
      contract.checks[i].node = id;
      contract.children[i].node = id;
    }
  } else if (change === "remover") {
    contract.children.pop();
    contract.checks.pop();
    spec.nodes.pop();
  } else if (change === "destinos") {
    [contract.children[0].path, contract.children[1].path] = ["b.json", "a.json"];
  } else if (change === "colisão") contract.children[1].path = "a.json";
  else if (change === "opcional") contract.children[1].required = false;
  else if (change === "tarefa") spec.nodes[1].prompt = "b objetivo novo";
  else if (change === "material") args.b[0].id = 10;
  else if (change === "ordem") spec.nodes.reverse();
  else if (change === "regra") contract.checks[0].input = "b";
  else throw new Error("cenário desconhecido");
}
const keys = new Map();
let count = 0;
const core = bindChildSession(
  new OrchestrationCore({
    idSource: () => (mode === "mesmo-id" ? "repetido" : "sub-" + process.pid + "-" + ++count),
    maxParallel: 2,
    maxSubsessions: 4,
    buildSubagentPrompt: () => "controle",
    runChild: async (id, config) => {
      const key = config.prompt[0];
      log("child", key);
      const row = args[key][0];
      const output = JSON.stringify({ grupos: { [row.sala]: [row.id] } });
      const dispatch = config.wrapDispatch(async (name, data) => {
        if (name !== "write_file") throw new Error("escrita esperada");
        const res = writeFileTool(data);
        if (!JSON.parse(res).ok || readFileSync(data.path, "utf8") !== output)
          throw new Error("falha na escrita");
        log("write", key);
        if (phase === "effect" && key === last) await barrier();
        return res;
      }, id);
      if (phase === "stale" && key === last) await barrier();
      await dispatch("write_file", { path: key + ".json", content: output });
      return {
        status: "complete",
        output,
        tokensIn: 22,
        tokensOut: 8,
        cacheReadTokens: 4,
        cacheWriteTokens: 3,
        reasoningTokens: 2,
        model: "local",
        provider: "local",
        errorKind: null,
        retryAfter: null,
        usageUncertain: key === "a" && mode === "incerto",
      };
    },
  }),
  "sessao-privada",
);
class Runtime extends OrchestrationChildRuntime {
  spawn(request) {
    const key = request.prompt[0];
    log("spawn", key);
    const id = super.spawn(request);
    keys.set(id, key);
    return id;
  }
  async collect(id, options) {
    const value = await super.collect(id, options);
    const key = keys.get(id);
    if ((key === last && phase === "confirm") || (key !== last && phase === "first"))
      await barrier();
    if (phase === "duplicate") await super.collect(id, options);
    log("collect", key);
    return value;
  }
}
let stopped = false;
const runtime = new Runtime(core, async (name, data) => {
  if (name !== "read_file") throw new Error("leitura esperada");
  log("read", data.path.charAt(0));
  if (phase === "read" && !stopped) {
    stopped = true;
    await barrier();
  }
  if (phase === "fail-read") {
    if (data.path === "a.json") return JSON.stringify({ ok: false, error: "reteste" });
    await barrier();
  }
  if (phase === "retry" && data.path === "b.json")
    return JSON.stringify({ ok: false, error: "controle" });
  return readFileTool(data);
});
const service = new WorkflowService({ runtime, store, homeRoot: home });
const result =
  phase === "status"
    ? { view: await service.status(run), list: service.list() }
    : phase === "explicit" || phase.startsWith("change-")
      ? await service.runAndWait(spec, args, { resumeRunId: run })
      : phase === "cancel"
        ? await service.cancel(run)
        : run === "-"
          ? await service.runAndWait(spec, args)
          : await service.runAndWait(
              null,
              {},
              { resumeRunId: run, ...(phase === "budget" ? { tokenBudget: 30 } : {}) },
            );
if (phase === "complete") await barrier();
con.close();
process.send(result);
process.disconnect();
