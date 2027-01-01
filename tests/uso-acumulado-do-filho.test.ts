import { describe, expect, it } from "vitest";

import {
  OrchestrationCore,
  type ChildRunner,
  type CollectResult,
} from "../src/orchestration/core.js";
import { collectSessionTool } from "../src/orchestration/tools.js";
import {
  Budget,
  OrchestrationChildRuntime,
  validateSpec,
  WorkflowEngine,
} from "../src/workflow/index.js";
import { resultView } from "../src/workflow/service-rollup.js";

function turn(fields: Partial<CollectResult> = {}): CollectResult {
  return Object.freeze({
    status: "complete",
    output: "fim",
    tokensIn: 22,
    tokensOut: 8,
    cacheReadTokens: 3,
    cacheWriteTokens: 4,
    reasoningTokens: 5,
    provider: "local",
    model: "atual",
    retryAfter: null,
    errorKind: null,
    ...fields,
  });
}

function createCore(runChild: ChildRunner) {
  let id = 0;
  return new OrchestrationCore({
    idSource: () => "filho-" + String(++id),
    buildSubagentPrompt: () => "instrução",
    maxParallel: 1,
    maxSubsessions: 2,
    runChild,
  });
}

function scripted(...turns: CollectResult[]) {
  const calls: string[] = [];
  const core = createCore((id) => {
    const next = turns[calls.length];
    calls.push(id);
    if (!next) throw new Error("turno inesperado");
    return Promise.resolve(next);
  });
  return { core, calls };
}

async function settled(core: OrchestrationCore, id: string, wait = true) {
  const value = await core.collect(id, wait);
  if (value.kind !== "settled") throw new Error(value.kind);
  return value.result;
}

const measured = { usageUncertain: false, partial: false };
const missing = { usageUncertain: true };
const estimated = { usageUncertain: true, partial: true };

describe("uso acumulado após reorientação", () => {
  it.each([
    {
      name: "incerteza no início",
      turns: [missing, measured, measured],
      uncertain: true,
      partial: false,
    },
    { name: "incerteza no meio", turns: [measured, missing, {}], uncertain: true, partial: false },
    {
      name: "incerteza no fim",
      turns: [measured, measured, missing],
      uncertain: true,
      partial: false,
    },
    {
      name: "estimativa no início",
      turns: [estimated, measured, measured],
      uncertain: true,
      partial: true,
    },
    {
      name: "estimativa no meio",
      turns: [missing, estimated, missing],
      uncertain: true,
      partial: true,
    },
    {
      name: "estimativa no fim",
      turns: [measured, measured, estimated],
      uncertain: true,
      partial: true,
    },
    {
      name: "tudo medido",
      turns: [measured, measured, measured],
      uncertain: false,
      partial: false,
    },
  ])("$name", async ({ turns, uncertain, partial }) => {
    const { core, calls } = scripted(
      turn({
        ...turns[0],
        tokensIn: 7,
        tokensOut: 3,
        cacheReadTokens: 1,
        cacheWriteTokens: 2,
        reasoningTokens: 3,
      }),
      turn({
        ...turns[1],
        tokensIn: 11,
        tokensOut: 5,
        cacheReadTokens: 5,
        cacheWriteTokens: 7,
        reasoningTokens: 9,
      }),
      turn(turns[2]),
    );
    const { subId } = core.spawn({ prompt: "inicial" });
    await settled(core, subId);
    for (const prompt of ["segundo", "terceiro"]) {
      expect(core.steer(subId, prompt)).toEqual({ queued: false });
      await settled(core, subId);
    }
    const final = await settled(core, subId, false);
    expect(final).toMatchObject({
      tokensIn: 40,
      tokensOut: 16,
      cacheReadTokens: 9,
      cacheWriteTokens: 13,
      reasoningTokens: 17,
    });
    expect(final.usageUncertain).toBe(uncertain);
    expect(final.partial === true).toBe(partial);
    const envelope = await collectSessionTool(core, { sub_id: subId, wait: true });
    expect(JSON.parse(envelope)).toMatchObject({
      tokens_in: 40,
      tokens_out: 16,
      cache_read_tokens: 9,
      cache_write_tokens: 13,
      reasoning_tokens: 17,
      usage_uncertain: uncertain,
    });
    expect(await settled(core, subId)).toEqual(final);
    expect(calls).toEqual([subId, subId, subId]);
  });

  it("não inventa campos opcionais quando o executor omite ambos", async () => {
    const { core } = scripted(turn(), turn());
    const { subId } = core.spawn({ prompt: "inicial" });
    await settled(core, subId);
    core.steer(subId, "mais");
    const final = await settled(core, subId);
    expect(final).not.toHaveProperty("partial");
    expect(final).not.toHaveProperty("usageUncertain");
  });

  it("uma parcela estimada já implica incerteza mesmo sem a indicação redundante", async () => {
    const { core } = scripted(turn({ partial: true }), turn(measured));
    const { subId } = core.spawn({ prompt: "inicial" });
    expect(await settled(core, subId)).toMatchObject(estimated);
    core.steer(subId, "fim");
    expect(await settled(core, subId)).toMatchObject(estimated);
  });

  it("não restaura estado, vínculos ou erro anteriores ao retomar um filho interrompido", async () => {
    const { core, calls } = scripted(
      turn({
        ...estimated,
        output: "antiga",
        outcome: "failed",
        toolCalls: [{ name: "read_file" }],
      }),
      turn({
        status: "error",
        errorKind: "quota_exhausted",
        retryAfter: 30,
        output: "falha",
        model: "anterior",
      }),
      turn({
        status: "interrupted",
        errorKind: "cancelled",
        output: "",
        provider: "anterior",
        partial: false,
      }),
      turn({ output: "corrigida" }),
    );
    const { subId } = core.spawn({ prompt: "inicial" });
    const initial = await settled(core, subId);
    core.steer(subId, "segunda");
    const failed = await settled(core, subId);
    expect(failed).toMatchObject({
      status: "error",
      errorKind: "quota_exhausted",
      retryAfter: 30,
      output: "falha",
    });
    expect(failed).not.toHaveProperty("toolCalls");
    expect(failed).not.toHaveProperty("outcome");
    core.steer(subId, "terceira");
    const interrupted = await settled(core, subId);
    expect(interrupted).toMatchObject({
      status: "interrupted",
      errorKind: "cancelled",
      output: "",
      retryAfter: null,
    });
    core.steer(subId, "última");
    expect(await settled(core, subId)).toStrictEqual(
      turn({
        ...estimated,
        output: "corrigida",
        tokensIn: 88,
        tokensOut: 32,
        cacheReadTokens: 12,
        cacheWriteTokens: 16,
        reasoningTokens: 20,
      }),
    );
    expect(initial).toMatchObject({ output: "antiga", tokensIn: 22 });
    expect(calls).toHaveLength(4);
  });

  it("cancelar a correção na fila conserva o gasto anterior e não executa outro turno", async () => {
    let release!: () => void;
    const blocker = new Promise<CollectResult>((resolve) => {
      release = () => {
        resolve(turn(measured));
      };
    });
    const calls: string[] = [];
    const core = createCore((id, config) => {
      calls.push(config.prompt);
      return id === "filho-2" ? blocker : Promise.resolve(turn(estimated));
    });
    const { subId } = core.spawn({ prompt: "inicial" });
    const first = await settled(core, subId);
    const other = core.spawn({ prompt: "ocupa vaga" });
    try {
      core.steer(subId, "cancelada");
      expect(await settled(core, subId, false)).toEqual(first);
      expect(core.cancel(subId)).toBe(true);
      expect(await settled(core, subId)).toStrictEqual(
        turn({
          ...estimated,
          status: "interrupted",
          output: "",
          provider: "unknown",
          model: "unknown",
          errorKind: "cancelled",
        }),
      );
    } finally {
      release();
    }
    expect(await settled(core, other.subId)).toStrictEqual(turn(measured));
    expect(calls).toEqual(["inicial", "ocupa vaga"]);
  });
});

describe("correção de JSON e projeção do workflow", () => {
  it.each([
    { name: "primeiro turno incerto", first: missing, last: measured, uncertain: 1, partial: 0 },
    { name: "correção incerta", first: measured, last: missing, uncertain: 1, partial: 0 },
    { name: "dois turnos incertos", first: missing, last: missing, uncertain: 1, partial: 0 },
    {
      name: "estimativa antes da correção",
      first: estimated,
      last: measured,
      uncertain: 1,
      partial: 1,
    },
    { name: "duas estimativas", first: estimated, last: estimated, uncertain: 1, partial: 1 },
    { name: "tudo medido", first: measured, last: measured, uncertain: 0, partial: 0 },
  ])("$name", async ({ first, last, uncertain, partial }) => {
    const { core, calls } = scripted(
      turn({ ...first, output: "JSON inválido" }),
      turn({ ...last, output: '{"ok":true}' }),
      turn(measured),
    );
    const spec = validateSpec({
      meta: { name: "correcao" },
      nodes: [
        {
          id: "a",
          type: "agent",
          prompt: "responda em JSON",
          schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
        },
        { id: "b", type: "agent", prompt: "finalize", depends_on: ["a"] },
      ],
    });
    if ("issues" in spec) throw new Error(spec.message);
    const runtime = new OrchestrationChildRuntime(core);
    const budget = new Budget({ tokenBudget: 300, maxFanout: 1, lifetime: 2 });
    const engine = new WorkflowEngine({ runtime, budget });
    const result = await engine.run(spec);
    const view = () => resultView({ id: engine.runId, name: spec.name, engine }, result);
    const status = view();
    expect(calls).toEqual(["filho-1", "filho-1", "filho-2"]);
    expect(status).toMatchObject({
      status: "complete",
      outputs: { a: { ok: true }, b: "fim" },
      faults: [],
      leaf_respawns: 0,
      validation_retries: 1,
      tokens_in: 66,
      tokens_out: 24,
      cache_read_tokens: 9,
      cache_write_tokens: 12,
      reasoning_tokens: 15,
      usage_uncertain_leaves: uncertain,
      partial_leaves: partial,
      token_budget: { total: 300, spent: 90, remaining: 210 },
    });
    expect(budget.estimatedLeafCost).toBe(uncertain === 1 ? 30 : 45);
    expect(budget.lifetimeRemaining).toBe(0);
    const options = { wait: true, timeoutSeconds: 1 };
    expect(await runtime.collect("filho-1", options)).toMatchObject({
      usageUncertain: uncertain === 1,
      usage: { inputTokens: 44, outputTokens: 16 },
    });
    expect(await runtime.collect("filho-2", options)).toMatchObject({
      usageUncertain: false,
      usage: { inputTokens: 22, outputTokens: 8 },
    });
    expect(view()).toEqual(status);
    expect(calls).toHaveLength(3);
  });
});
