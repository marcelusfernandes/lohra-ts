import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";
import { Budget } from "../src/workflow/budget.js";
import { WorkflowEngine, validateSpec, type ChildRuntime } from "../src/workflow/index.js";
import { toolResult } from "../src/tools/envelope.js";

const file = { node: "pagamentos", path: "report.csv" };
const artifacts = [file];
const input_schema = {
  type: "object",
  required: ["csv"],
  properties: { csv: { type: "string", pattern: "^id,valor_centavos\\n" } },
};
const schema = {
  type: "object",
  required: ["quantidade"],
  properties: { quantidade: { type: "integer" } },
};
const output = { node: "pagamentos", schema };
const prompt = "Some os pagamentos de ${args.csv}";
const args = { csv: "id,valor_centavos\n1,100\n" };
const contents = "quantidade\n1\n";
const write = {
  path: file.path,
  bytes: Buffer.byteLength(contents),
  sha256: createHash("sha256").update(contents).digest("hex"),
};
const receipt = toolResult(contents, { path: file.path, truncated: false });

function spec(contracts?: unknown, structured = false) {
  const parsed = validateSpec({
    meta: { name: "csv-controle-rev", ...(contracts === undefined ? {} : { contracts }) },
    inputs: { csv: {} },
    nodes: [{ id: "pagamentos", type: "agent", prompt, ...(structured ? { schema } : {}) }],
  });
  if ("issues" in parsed) throw new Error(parsed.message);
  return parsed;
}

function fake(answer: string, writes: (typeof write)[] = []) {
  const runtime = {
    spawn: vi.fn(() => "leaf"),
    collect: () => ({ status: "complete" as const, output: answer, artifacts: writes }),
    steer: vi.fn(),
    cancel: vi.fn(),
    callTool: vi.fn(() => ({ status: "ok" as const, output: receipt })),
  } satisfies ChildRuntime;
  return { runtime, engine: new WorkflowEngine({ runtime }) };
}

describe("workflow delivery contracts (#1103)", () => {
  it("fails when the declared CSV output is absent despite a confident reply", async () => {
    const { engine, runtime } = fake("Pronto. Arquivo salvo.");
    const result = await engine.run(spec({ artifacts }), args);
    expect(result.status).toBe("failed");
    expect(result.faults.join(" ")).toMatch(/artifact.*write/u);
    expect(runtime.callTool).not.toHaveBeenCalled();
  });

  it("rejects the missing CSV input in session 5 before starting a leaf", async () => {
    const { engine, runtime } = fake('Sem dados, não vou inventar {"quantidade":0}.');
    const result = await engine.run(spec({ input_schema, output }), { csv: "ARQUIVO_AUSENTE" });
    expect(result.status).toBe("failed");
    expect(result.faults.join(" ")).toMatch(/input_schema/u);
    expect(JSON.stringify(result.faults)).not.toContain("ARQUIVO_AUSENTE");
    expect(runtime.spawn).not.toHaveBeenCalled();
  });

  it("keeps legacy freeform text and input-only checks unverified", async () => {
    for (const contracts of [undefined, { input_schema }]) {
      const { engine } = fake("Sem dados.");
      expect(await engine.run(spec(contracts), args)).toMatchObject({
        status: "complete",
        deliveryStatus: "unverified",
        outputs: { pagamentos: "Sem dados." },
      });
    }
  });

  it("checks typed values without parsing an example from the text", async () => {
    const valid = fake('{"quantidade":1}');
    expect(await valid.engine.run(spec({ input_schema, output }, true), args)).toMatchObject({
      status: "complete",
      deliveryStatus: "validated",
    });
    const invalid = fake('não inventar {"quantidade":0}');
    const failure = await invalid.engine.run(spec({ output }), args);
    expect(failure).toMatchObject({ status: "failed", deliveryStatus: "failed" });
    expect(failure.faults.join(" ")).toMatch(/output/u);
    expect(failure.faults.join(" ")).not.toContain("inventar");
  });

  it.each([
    null,
    {},
    { required_files: [] },
    { input_schema: "wrong" },
    { output: {} },
    { output: { node: "missing", schema } },
    { artifacts: [] },
    { artifacts: [file, file] },
    { artifacts: [{ ...file, node: "missing" }] },
    { artifacts: Array.from({ length: 100 }, (_, i) => ({ ...file, path: String(i) })) },
    ...[
      "/etc/passwd",
      "C:\\file",
      "../x",
      "a/../x",
      "a\\..\\x",
      "bad\u0000",
      "CON",
      ".",
      "a:ads",
      " ",
    ].map((path) => ({ artifacts: [{ ...file, path }] })),
  ])("rejects invalid contracts before side effects (%#)", async (contracts) => {
    const { runtime, engine } = fake("ok");
    const result = await engine.run(spec(contracts), args);
    expect(result).toMatchObject({ status: "failed", deliveryStatus: "failed" });
    expect(result.faults.join(" ")).toContain("contracts");
    expect(runtime.spawn).not.toHaveBeenCalled();
    expect(runtime.callTool).not.toHaveBeenCalled();
  });

  it("revalidates a cached producer without another write and catches a later removal", async () => {
    const { runtime, engine } = fake("done", [write]);
    const task = spec({ artifacts });
    expect(await engine.run(task, args)).toMatchObject({ deliveryStatus: "validated" });
    expect(await engine.run(task, args)).toMatchObject({ deliveryStatus: "validated" });
    runtime.callTool.mockReturnValue({ status: "ok", output: "{}" });
    expect(await engine.run(task, args)).toMatchObject({
      status: "failed",
      deliveryStatus: "failed",
    });
    expect(runtime.spawn).toHaveBeenCalledOnce();
    expect(runtime.callTool).toHaveBeenCalledTimes(3);
  });

  it("preserves cancellation during delivery and charges checks to the lifetime", async () => {
    const { runtime, engine } = fake("done", [write]);
    runtime.callTool.mockImplementation(() => {
      engine.cancel();
      return { status: "ok", output: receipt };
    });
    expect(await engine.run(spec({ artifacts }), args)).toMatchObject({
      status: "cancelled",
      deliveryStatus: "unverified",
    });
    const limited = new WorkflowEngine({ runtime, budget: new Budget({ lifetime: 1 }) });
    expect(await limited.run(spec({ artifacts }), args)).toMatchObject({
      status: "failed",
      deliveryStatus: "failed",
      capTrips: 1,
    });
    expect(runtime.callTool).toHaveBeenCalledOnce();
  });

  it("does not accept writes from an empty attempt followed by an unrelated success", async () => {
    const { runtime } = fake("done");
    const collect = vi.fn(runtime.collect);
    collect.mockReturnValueOnce({ status: "complete", output: "", artifacts: [write] });
    const engine = new WorkflowEngine({ runtime: { ...runtime, collect } });
    expect(await engine.run(spec({ artifacts }), args)).toMatchObject({
      status: "failed",
      deliveryStatus: "failed",
    });
    expect(collect).toHaveBeenCalledTimes(2);
    expect(runtime.callTool).not.toHaveBeenCalled();
  });

  it("charges and rereads a declared agent write via the sandbox", async () => {
    const { runtime, engine } = fake("done", [write]);
    expect(await engine.run(spec({ artifacts }), args)).toMatchObject({
      status: "complete",
      deliveryStatus: "validated",
    });
    expect(runtime.callTool).toHaveBeenCalledOnce();
    expect(runtime.callTool).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "read_file",
        args: { path: file.path },
        causalContext: expect.objectContaining({ nodePath: [file.node] }) as unknown,
      }),
    );
  });

  it.each([
    "bad JSON",
    "{}",
    toolResult(contents, { path: file.path, truncated: true }),
    toolResult(contents, { path: "other", truncated: false }),
    toolResult(contents.replace("1", "0"), { path: file.path, truncated: false }),
  ])("fails closed for a different or unreadable file (%#)", async (envelope) => {
    const { runtime, engine } = fake("ok", [write]);
    runtime.callTool.mockReturnValue({ status: "ok", output: envelope });
    const result = await engine.run(spec({ artifacts }), args);
    expect(result).toMatchObject({ status: "failed", deliveryStatus: "failed" });
    expect(result.faults.join(" ")).not.toContain("quantidade");
  });
});
