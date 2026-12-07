import { describe, expect, it, vi } from "vitest";

import {
  contentHash,
  MemoryWorkflowCache,
  validateSpec,
  WorkflowEngine,
  type ChildResult,
} from "../src/workflow/index.js";
import { parseAndValidate } from "../src/workflow/output-validation.js";

const schema = {
  type: "object",
  required: ["quantidade", "total_centavos"],
  properties: { quantidade: { type: "integer" }, total_centavos: { type: "integer" } },
  additionalProperties: false,
};
const zero = { quantidade: 0, total_centavos: 0 };
const json = JSON.stringify(zero);
const fence = "```json\n" + json + "\n```";
// Session 5 (#1103). The CSV was missing and the example was explicitly declined.
const refusal =
  'Não vou devolver `{"quantidade":0,"total_centavos":0}` como se tivesse sido calculado sobre os dados, porque isso seria inventar um resultado';
const prompt = "conferir ${args.csv}";
const agent = { id: "pagamentos", type: "agent", prompt, tool_less: true };
const structured = { ...agent, schema };
const pipeline = {
  id: "p",
  type: "pipeline",
  items: ["item"],
  stages: [{ prompt, schema }, { prompt: "publicar ${stage.result}" }],
};
const name = "csv-controle-rev";
const runId = "same";

function execute(nodes: unknown[], answers: unknown[], cache = new MemoryWorkflowCache()) {
  const spec = validateSpec({ meta: { name }, inputs: { csv: {} }, nodes });
  if ("issues" in spec) throw new Error(spec.message);
  const spawn = vi.fn(() => "child");
  const steer = vi.fn();
  let index = 0;
  const runtime = {
    spawn,
    steer,
    cancel: vi.fn(),
    collect: (): ChildResult => ({ status: "complete", output: answers[index++] }),
  };
  const result = new WorkflowEngine({ runtime, cache, runId }).run(spec, {
    csv: "ARQUIVO_AUSENTE",
  });
  return { result, spawn, steer };
}

describe("whole structured answers (#1104)", () => {
  it("exhausts two corrections without publishing the refused example to dependents or cache", async () => {
    const cache = new MemoryWorkflowCache();
    const put = vi.spyOn(cache, "put");
    const consumer = {
      id: "publicar",
      type: "agent",
      prompt: "usar ${pagamentos}",
      depends_on: ["pagamentos"],
    };
    const run = execute([structured, consumer], [refusal, refusal, refusal], cache);
    const result = await run.result;
    expect(result.status).toBe("failed");
    expect(result.outputs).toEqual({ pagamentos: null, publicar: null });
    expect(result.faults).toContainEqual(
      expect.stringContaining("schema not satisfied after retries"),
    );
    expect(run.steer).toHaveBeenCalledTimes(2);
    expect(run.spawn).toHaveBeenCalledTimes(1);
    expect(put).not.toHaveBeenCalled();
  });

  it("keeps the original unstructured workflow's text", async () => {
    const result = await execute([agent], [refusal]).result;
    expect(result.status).toBe("complete");
    expect(result.outputs.pagamentos).toBe(refusal);
  });

  it.each([
    `prefix ${json}`,
    `${json} suffix`,
    `prefix ${fence}`,
    `${fence} suffix`,
    `${json} ${json}`,
    `${fence}\n${fence}`,
    `[${json}`,
    `${json}]`,
  ])("rejects a fragment in both paths: %s", async (text) => {
    expect(parseAndValidate(text, schema).ok).toBe(false);
    const run = execute([pipeline], [text, text, text]);
    const result = await run.result;
    expect(result.outputs.p).toEqual([null]);
    expect(result.validationRetries).toBe(2);
    expect(run.spawn).toHaveBeenCalledTimes(3);
  });

  it.each([json, fence, " \n```\n" + json + "\n```\n", zero])(
    "accepts a whole answer %j",
    async (answer) => {
      const run = execute([structured], [answer]);
      expect((await run.result).outputs.pagamentos).toEqual(zero);
      expect(run.steer).not.toHaveBeenCalled();
    },
  );

  it("keeps JSON strings, embedded backticks and native values intact", () => {
    const text = "literal " + fence;
    expect(parseAndValidate(JSON.stringify(text), { type: "string" })).toMatchObject({
      ok: true,
      value: text,
    });
    expect(parseAndValidate("plain prose", { type: "string" }).ok).toBe(false);
    for (const value of [[zero], false, 42, null]) {
      expect(parseAndValidate(value, {})).toMatchObject({ ok: true, value });
    }
  });

  it("publishes only the valid correction and replays it", async () => {
    const cache = new MemoryWorkflowCache();
    const corrected = { quantidade: 1, total_centavos: 150 };
    const run = execute([structured], [refusal, JSON.stringify(corrected)], cache);
    expect((await run.result).outputs.pagamentos).toEqual(corrected);
    expect(run.steer).toHaveBeenCalledTimes(1);
    const replay = execute([structured], [], cache);
    expect((await replay.result).outputs.pagamentos).toEqual(corrected);
    expect(replay.spawn).not.toHaveBeenCalled();
  });

  it("does not trust legacy structured cells even if their extracted object matches", async () => {
    const cache = new MemoryWorkflowCache();
    const rendered = "conferir ARQUIVO_AUSENTE";
    cache.put(
      runId,
      contentHash(name, null, "pagamentos", "agent", rendered, schema, null, null),
      "pagamentos",
      zero,
      null,
    );
    cache.put(runId, contentHash(name, null, "p", 0, 0, "item", rendered, schema), "p", zero, null);
    const run = execute([structured, pipeline], Array<string>(6).fill(refusal), cache);
    const result = await run.result;
    expect(result.outputs).toEqual({ pagamentos: null, p: [null] });
    expect(result.validationRetries).toBe(4);
  });
});
