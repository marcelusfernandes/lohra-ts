import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { parseSkillMd } from "../src/skills/store.js";
import { WorkflowService, WorkflowTool, type ChildRuntime } from "../src/workflow/index.js";

const skill = parseSkillMd(
  readFileSync(
    resolve(import.meta.dirname, "../assets/skills/workflow-authoring/SKILL.md"),
    "utf8",
  ),
);
const intro = skill.body.split(/^## 1\./mu)[0] ?? "";

function example() {
  const json = intro.match(/^```json\n([\s\S]*?)\n```$/mu)?.[1];
  if (!json) throw new Error("Falta a chamada de run_workflow com checks na abertura da skill");
  return JSON.parse(json) as { spec: unknown; args: { orders: unknown[] } };
}

const correct = { total: 3, units: 9, depots: { east: [2, 12], other: [8] }, rush: [8, 12] };

async function run(answer: typeof correct) {
  const call = example();
  const runtime = {
    spawn: vi.fn<ChildRuntime["spawn"]>(() => "leaf"),
    collect: () => ({ status: "complete" as const, output: JSON.stringify(answer) }),
    steer: vi.fn(),
    cancel: vi.fn(),
  } satisfies ChildRuntime;
  const tool = new WorkflowTool(new WorkflowService({ runtime, idSource: () => "orders" }));
  expect(JSON.parse(tool.run(call))).toEqual({ ok: true, status: "started", run_id: "orders" });
  const status: unknown = JSON.parse(await tool.status({ run_id: "orders", wait: true }));
  expect(runtime.spawn).toHaveBeenCalledOnce();
  const request = runtime.spawn.mock.calls[0]?.[0];
  expect(request?.prompt).toContain(JSON.stringify(call.args.orders));
  expect(request?.toolLess).toBe(true);
  expect(request?.forcedTool).toBeDefined();
  return status;
}

describe("workflow-authoring exige prova de cálculos (#1184)", () => {
  it("orienta a escolher checks antes dos nós e conferir o veredito antes de repetir efeitos", () => {
    const text = intro.replace(/^```json[\s\S]*?^```/mu, "").replace(/\s+/gu, " ");
    expect(text).toContain("meta.contracts.checks");
    expect(text).toMatch(/original.*`args`/iu);
    expect(text).toMatch(/`workflow_status`.*`delivery_status`.*`validated`/u);
    expect(text).toMatch(/partial.*(?:retry|resume).*effects/iu);
  });

  it("confere a saída tipada contra as linhas da própria chamada de exemplo", async () => {
    expect(await run(correct)).toMatchObject({
      status: "complete",
      delivery_status: "validated",
      outputs: { report: correct },
      faults: [],
    });
  });

  it.each([
    { rule: 0, wrong: { total: 2 } },
    { rule: 1, wrong: { units: 8 } },
    { rule: 2, wrong: { depots: { east: [8, 12], other: [2] } } },
    { rule: 3, wrong: { rush: [2, 12] } },
    { rule: 3, wrong: { rush: [12, 8] } },
  ])("reprova valor de mesmo formato na regra $rule (caso %#)", async ({ rule, wrong }) => {
    expect(await run({ ...correct, ...wrong })).toMatchObject({
      status: "failed",
      delivery_status: "failed",
      validation_retries: 0,
      faults: [`meta.contracts: check ${String(rule)} mismatch`],
    });
  });
});
