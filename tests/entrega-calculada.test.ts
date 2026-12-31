import { describe, expect, it, vi } from "vitest";
import { WorkflowEngine, validateSpec, type ChildRuntime } from "../src/workflow/index.js";
import { prepareDeliveryChecks, verifyDeliveryChecks } from "../src/workflow/delivery-checks.js";

const rows = [
  { numero: 25, marco: 13, tags: ["human", "blocked"], valor: 75 },
  { numero: 8, marco: 13, tags: ["human"], valor: -20 },
  { numero: 3, marco: null, tags: [], valor: 100 },
];
const args = { issues: rows };
const count = { op: "count", input: "issues", node: "report", field: "total" };
const sum = { ...count, op: "sum", field: "soma", by: "valor" };
const group = {
  ...count,
  op: "group_ids",
  field: "marcos",
  by: "marco",
  id: "numero",
  missing: "sem",
};
const filter = {
  ...count,
  op: "filter_ids",
  field: "humanas",
  by: "tags",
  id: "numero",
  contains: "human",
};
const blocked = { ...filter, field: "bloqueadas", contains: "blocked" };
const checks = [count, sum, group, filter, blocked];
const answer = {
  total: 3,
  soma: 155,
  marcos: { "13": [8, 25], sem: [3] },
  humanas: [8, 25],
  bloqueadas: [25],
};
const schema = {
  type: "object",
  required: ["total", "marcos"],
  properties: { total: { type: "integer" }, marcos: { type: "object" } },
};
const output = { node: "report", schema };
function spec(contracts: unknown) {
  const parsed = validateSpec({
    meta: { name: "triagem", contracts },
    nodes: [{ type: "agent", id: "report", prompt: "triagem", schema, tool_less: true }],
  });
  if ("issues" in parsed) throw new Error(parsed.message);
  return parsed;
}
function setup(value: unknown) {
  const runtime = {
    spawn: vi.fn(() => "leaf"),
    collect: () => ({ status: "complete" as const, output: JSON.stringify(value) }),
    steer: vi.fn(),
    cancel: vi.fn(),
  } satisfies ChildRuntime;
  return { runtime, engine: new WorkflowEngine({ runtime }) };
}

describe("delivery computed from caller inputs (#1174)", () => {
  it.each([null, "field", { source: "unknown" }])(
    "preserves reserved JSON keys for the engine to reject before execution (%#)",
    async (value) => {
      const rule = { ...count, ["__proto__"]: value };
      const contracts = { checks: [rule] };
      const task = spec(JSON.parse(JSON.stringify(contracts)) as unknown);
      const { engine, runtime } = setup(answer);
      const result = await engine.run(task, args);
      expect(result).toMatchObject({
        status: "failed",
        deliveryStatus: "failed",
        faults: ["meta.contracts: invalid checks or source data"],
      });
      expect(runtime.spawn).not.toHaveBeenCalled();
      expect(JSON.stringify(task.meta.contracts)).toBe(JSON.stringify(contracts));
    },
  );

  it("rejects the wrong partition and total that a schema alone accepts", async () => {
    const swapped = { ...answer, total: 2, marcos: { "13": [3, 25], sem: [8] } };
    const { engine, runtime } = setup(swapped);
    expect(await engine.run(spec({ output }), args)).toMatchObject({
      status: "complete",
      deliveryStatus: "validated",
    });
    const result = await engine.run(spec({ output, checks }), args);
    expect(result).toMatchObject({ status: "failed", deliveryStatus: "failed" });
    expect(result.faults).toEqual(["meta.contracts: check 0 mismatch"]);
    expect(runtime.spawn).toHaveBeenCalledOnce();
  });

  it("checks every rule on typed results, including overlapping filters, and rechecks cache hits", async () => {
    const { engine, runtime } = setup(answer);
    const task = spec({ checks });
    expect(await engine.run(task, args)).toMatchObject({
      status: "complete",
      deliveryStatus: "validated",
    });
    const updated = rows.map((row) => ({ ...row, valor: 100 }));
    expect(await engine.run(task, { issues: updated })).toMatchObject({
      status: "failed",
      deliveryStatus: "failed",
      faults: ["meta.contracts: check 1 mismatch"],
    });
    expect(runtime.spawn).toHaveBeenCalledOnce();
    expect(rows.map((row) => row.numero)).toEqual([25, 8, 3]);
  });

  it("still enforces independent output and artifact requirements", async () => {
    const { engine } = setup(answer);
    const wrong = { ...output, schema: { type: "object", required: ["other"] } };
    for (const more of [{ output: wrong }, { artifacts: [{ node: "report", path: "data.txt" }] }]) {
      const failed = await engine.run(spec({ checks, ...more }), args);
      expect(failed).toMatchObject({ status: "failed", deliveryStatus: "failed" });
      expect(failed.faults.join(" ")).toMatch(/output schema|missing confirmed write/u);
    }
  });

  it.each([
    { total: 4 },
    { soma: "155" },
    { soma: 156 },
    { humanas: [25, 8] },
    { humanas: [8, 8] },
    { bloqueadas: [] },
    { bloqueadas: [25, 8] },
    { bloqueadas: undefined },
    { marcos: { "13": [3, 25], sem: [8] } },
    { marcos: { "13": [8, 8], sem: [3] } },
    { marcos: { "13": [8, 25], sem: [3], extra: [] } },
    { marcos: { "13": [8, 25] } },
    { marcos: { "13": [25, 8], sem: [3] } },
    { marcos: { "13": ["8", 25], sem: [3] } },
  ])("rejects plausible but inaccurate values (%#)", async (delta) => {
    const { engine } = setup({ ...answer, ...delta });
    const result = await engine.run(spec({ checks, output }), args);
    expect(result).toMatchObject({ status: "failed", deliveryStatus: "failed" });
    expect(result.faults).toEqual([
      expect.stringMatching(/^meta\.contracts: check [0-4] mismatch$/u),
    ]);
  });

  it.each(
    [
      null,
      [],
      [null],
      {},
      [false],
      [count, count],
      [{ ...count, op: "unknown" }],
      [{ ...count, node: "absent" }],
      [{ ...count, field: "constructor" }],
      [{ ...count, field: "nested.path" }],
      [{ ...sum, by: "__proto__" }],
      [{ ...group, id: "toString" }],
      [{ ...group, missing: "prototype" }],
      [{ ...filter, contains: "" }],
      [{ ...count, input: "private_source" }],
      [{ ...count, extra: 1 }],
      [{ ...count, by: "wrong" }],
      Array.from({ length: 17 }, (_, i) => ({ ...count, field: "c" + String(i) })),
    ].map((raw) => [raw] as const),
  )("rejects bad declarations before any effect (%#)", async (raw) => {
    const { engine, runtime } = setup(answer);
    const result = await engine.run(spec({ checks: raw }), args);
    expect(result).toMatchObject({ status: "failed", deliveryStatus: "failed" });
    expect(result.faults.join(" ")).not.toContain("private_source");
    expect(runtime.spawn).not.toHaveBeenCalled();
  });

  it.each(
    [
      null,
      [],
      [null],
      [{}],
      [{ valor: 0 }],
      [rows[0], rows[0]],
      [{ ...rows[0], tags: [5] }],
      [{ ...rows[0], tags: "human" }],
      [{ ...rows[0], tags: Array.from({ length: 129 }, () => "human") }],
      [{ ...rows[0], numero: Number.MAX_SAFE_INTEGER + 1 }],
      [{ ...rows[0], marco: "constructor" }],
      [{ ...rows[0], marco: false }],
      [{ ...rows[0], marco: "sem" }, rows[2]],
      [rows[0], { ...rows[1], marco: "13" }],
      [{ ...rows[0], valor: 0.5 }],
      [{ ...rows[0], valor: Number.MAX_SAFE_INTEGER }, rows[2]],
      Array.from({ length: 4097 }, (_, numero) => ({ ...rows[0], numero })),
    ].map((issues) => [issues] as const),
  )("rejects invalid source data before spawn (%#)", async (issues) => {
    const { engine, runtime } = setup(answer);
    expect(await engine.run(spec({ checks }), { issues })).toMatchObject({
      status: "failed",
      deliveryStatus: "failed",
    });
    expect(runtime.spawn).not.toHaveBeenCalled();
  });

  it("rejects missing inputs without misreporting a valid declaration", async () => {
    const { engine, runtime } = setup(answer);
    const failure = await engine.run(spec({ checks }), {});
    expect(failure.faults).toEqual(["meta.contracts: invalid checks or source data"]);
    const requires = { type: "object", required: ["issues"] };
    const missing = await engine.run(spec({ checks, input_schema: requires }), {});
    expect(missing.faults).toEqual(["meta.contracts: input_schema mismatch"]);
    expect(runtime.spawn).not.toHaveBeenCalled();
  });

  it("accepts exact limits and empty matches, but rejects holes and ambiguous declarations", () => {
    const values = Array.from({ length: 4096 }, (_, numero) => ({
      numero,
      marco: "first",
      tags: [],
    }));
    const rules = Array.from({ length: 16 }, (_, i) => ({ ...count, field: "n" + String(i) }));
    expect(prepareDeliveryChecks(rules, { issues: values }, () => true)).not.toBeNull();
    expect(prepareDeliveryChecks([count], { issues: [...values, {}] }, () => true)).toBeNull();
    expect(
      prepareDeliveryChecks([count], { issues: new Array<unknown>(1) }, () => true),
    ).toBeNull();
    expect(
      prepareDeliveryChecks([{ ...count, field: "f".repeat(65) }], args, () => true),
    ).toBeNull();
    expect(
      prepareDeliveryChecks([{ ...filter, contains: "x".repeat(257) }], args, () => true),
    ).toBeNull();
    expect(
      prepareDeliveryChecks(
        [filter],
        { issues: [{ numero: 1, tags: ["x".repeat(257)] }] },
        () => true,
      ),
    ).toBeNull();
    const grouped = {
      op: "group_ids",
      node: "report",
      field: "marcos",
      input: "issues",
      id: "numero",
      by: "marco",
    };
    expect(prepareDeliveryChecks([grouped], args, () => true)).toBeNull();
    const plan = prepareDeliveryChecks(
      [grouped, filter],
      { issues: values.slice(0, 1) },
      () => true,
    );
    if (!plan) throw new Error("missing plan");
    expect(
      verifyDeliveryChecks(plan, { report: { marcos: { first: [0] }, humanas: [] } }),
    ).toBeNull();
    expect(verifyDeliveryChecks(plan, { report: { marcos: { first: [0] } } })).not.toBeNull();
    expect(verifyDeliveryChecks([], {})).not.toBeNull();
  });

  it("freezes independent expectations and verifies multiple producers without running getters", () => {
    const local = structuredClone(args);
    const plan = prepareDeliveryChecks([sum, { ...filter, node: "tags" }], local, () => true);
    if (!plan) throw new Error("missing plan");
    local.issues.pop();
    expect(
      verifyDeliveryChecks(plan, { report: { soma: 155 }, tags: { humanas: [8, 25] } }),
    ).toBeNull();
    expect(verifyDeliveryChecks(plan, { report: answer })).not.toBeNull();
    const getter = vi.fn(() => 155);
    const report = Object.defineProperty({}, "soma", { enumerable: true, get: getter });
    expect(verifyDeliveryChecks(plan, { report, tags: answer })).not.toBeNull();
    expect(getter).not.toHaveBeenCalled();
    const inherited: Record<string, unknown> = Object.create({ issues: rows }) as Record<
      string,
      unknown
    >;
    expect(prepareDeliveryChecks([count], inherited, () => true)).toBeNull();
    expect(
      prepareDeliveryChecks(
        [sum],
        { issues: [Object.create({ valor: 1 }) as unknown] },
        () => true,
      ),
    ).toBeNull();
    expect(prepareDeliveryChecks([filter], { issues: [rows[0], rows[0]] }, () => true)).toBeNull();
    expect(
      prepareDeliveryChecks([group], { issues: [rows[1], { numero: 2 }] }, () => true),
    ).toBeNull();
  });
});
