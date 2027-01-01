import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { toolError, toolResult } from "../src/tools/envelope.js";
import type { PublicActivity } from "../src/watch/activity.js";
import type { WatchLine } from "../src/watch/terminal-render.js";
import { launch, waitFor } from "./fixtures/abertura-do-watch/processo.js";
import {
  answer,
  hidden,
  runId,
  sessionFixture,
} from "./fixtures/consultas-do-workflow-no-watch/sessao.js";

type ToolEvent = Extract<PublicActivity, { subject: "tool" }>;
type Monitor = ReturnType<typeof launch>;

const template = "modelo-privado-1408";
const missing = "modelo-inexistente-1408";
const spec = {
  meta: { name: hidden + "_FLUXO" },
  nodes: [{ id: "agente", type: "agent", prompt: hidden + "_PROMPT" }],
};
const admitted = [
  ["evaluating", "unknown"],
  ["admitted", "unknown"],
];
const started = [...admitted, ["started", "builtin"]];
const completed = [...started, ["completed", "builtin"]];
const failed = [...started, ["failed", "builtin"]];

function setup(hasTail: boolean, observed: boolean) {
  const root = mkdtempSync(join(tmpdir(), "lohra-consultas-workflow-"));
  const cleanup: (() => Promise<void>)[] = [];
  onTestFinished(async () => {
    try {
      for (const close of cleanup.reverse()) await close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  const fixture = sessionFixture(root, hasTail, observed, cleanup);
  const library = join(root, "lohra", "workflows");
  mkdirSync(library, { recursive: true });
  const model = join(library, template + ".json");
  const original = JSON.stringify(spec);
  writeFileSync(model, original);
  const monitor = observed ? launch(root, ["watch", "--json"], {}, cleanup) : undefined;
  return { fixture, monitor, root, model, original };
}

function records(monitor: Monitor): PublicActivity[] {
  return monitor.stdout.flatMap(({ text }) => {
    const row = JSON.parse(text) as WatchLine;
    return row.type === "event" ? [row.event] : [];
  });
}

function calls(monitor: Monitor): ToolEvent[][] {
  const groups = new Map<string, ToolEvent[]>();
  for (const event of records(monitor)) {
    if (event.subject !== "tool") continue;
    const group = groups.get(event.call);
    if (group) group.push(event);
    else groups.set(event.call, [event]);
  }
  return [...groups.values()];
}

const sequences = (groups: readonly ToolEvent[][]) =>
  groups.map((group) => group.map(({ phase, tool }) => [phase, tool]));

const toolsFinished = (groups: readonly ToolEvent[][]) =>
  groups.filter((group) =>
    ["completed", "failed", "returned", "refused"].includes(group.at(-1)?.phase ?? ""),
  ).length;

function waitForCalls(monitor: Monitor, count: number) {
  return waitFor(
    () => {
      const groups = calls(monitor);
      return toolsFinished(groups) === count ? groups : undefined;
    },
    () => "Watch não registrou " + String(count) + " conclusões: " + monitor.stderr(),
  );
}

function assertPublic(monitor: Monitor) {
  const events = records(monitor);
  const lines = JSON.stringify(monitor.stdout);
  for (const value of [hidden, template, missing, "workflow_status", "workflow_templates"])
    expect(lines).not.toContain(value);
  expect(new Set(events.map(({ origin, seq }) => JSON.stringify([origin, seq]))).size).toBe(
    events.length,
  );
  for (const group of calls(monitor)) {
    expect(group[0]?.call).toEqual(expect.any(String));
    expect(
      new Set(group.map(({ call, turn, session }) => JSON.stringify([call, turn, session]))).size,
    ).toBe(1);
    const numbers = group.map(({ seq }) => seq);
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
  }
}

async function exercise(hasTail: boolean, observed: boolean) {
  const { fixture, monitor, root, model, original } = setup(hasTail, observed);
  let admissions = 0;
  const pending = fixture.run(
    [
      answer(["workflow_templates", { name: template }], ["workflow_templates", { name: missing }]),
      answer(["run_workflow", { template }]),
      answer(
        ["workflow_status", { run_id: runId }],
        ["workflow_status", { run_id: hidden + "_AUSENTE" }],
      ),
      answer(["workflow_status", { run_id: runId, wait: true }], ["workflow_templates", {}]),
      answer(["workflow_status", { run_id: runId }], ["workflow_templates", {}]),
      answer(),
    ],
    { canDispatch: () => admissions++ < 8 },
  );
  // Register a rejection observer immediately so a failed turn never goes unhandled while awaiting Watch.
  const settled = pending.then(
    (outcome) => ({ outcome }),
    (error: unknown) => ({ error }),
  );
  let waiting: ToolEvent[][] | undefined;
  try {
    await waitFor(
      () => existsSync(fixture.ledger) || undefined,
      () => "o agente não entrou",
    );
    if (monitor) {
      // O último listing termina enquanto a consulta anterior segue aguardando.
      waiting = await waitForCalls(monitor, 6);
      expect(waiting).toHaveLength(7);
      expect(waiting[5]?.at(-1)?.phase).not.toBe("completed");
      expect(
        records(monitor).some(
          (event) => event.relation === "workflow" && event.phase === "completed",
        ),
      ).toBe(false);
    }
    await waitFor(
      () => fixture.requests() === 4 || undefined,
      () => "o provedor não chegou à consulta com espera",
    );
    expect(fixture.effects()).toBe("entrada\n");
    expect(fixture.durable()).toMatchObject({ status: "running" });
  } finally {
    fixture.release();
  }

  const done = await settled;
  if ("error" in done) throw done.error;
  const { toolCalls, apiCalls, usageTotal, cost } = done.outcome;
  const outputs = toolCalls?.map(({ result }) => JSON.parse(result) as Record<string, unknown>);
  expect(outputs).toEqual([
    expect.objectContaining({ ok: true, ref: template, spec }),
    { error: "template '" + missing + "' not found at " + join(dirname(model), missing + ".json") },
    { ok: true, run_id: runId, status: "started" },
    expect.objectContaining({ ok: true, status: "running" }),
    { error: "unknown workflow run '" + hidden + "_AUSENTE'" },
    expect.objectContaining({ ok: true, status: "complete" }),
    expect.objectContaining({ ok: true, templates: [expect.objectContaining({ ref: template })] }),
    expect.objectContaining({ ok: true, status: "complete" }),
  ]);
  for (const index of [3, 5, 7]) {
    if (hasTail) {
      const live = outputs?.[index]?.live_tail as { readonly next_cursor?: number } | undefined;
      expect(live?.next_cursor).toBeGreaterThan(0);
    } else expect(outputs?.[index]).not.toHaveProperty("live_tail");
  }
  expect(apiCalls).toBe(6);
  expect(usageTotal).toMatchObject({ inputTokens: 72, outputTokens: 24 });
  expect(fixture.effects()).toBe("entrada\nsaída\n");
  expect(fixture.runs()).toHaveLength(1);
  expect(fixture.durable()).toMatchObject({ status: "complete" });
  expect(readFileSync(model, "utf8")).toBe(original);

  if (monitor && waiting) {
    const final = await waitForCalls(monitor, 9);
    expect
      .soft(sequences(waiting))
      .toEqual([
        completed,
        failed,
        [...admitted, ["started", "run_workflow"], ["completed", "run_workflow"]],
        completed,
        failed,
        started,
        completed,
      ]);
    expect.soft(sequences(final)).toEqual([
      completed,
      failed,
      [...admitted, ["started", "run_workflow"], ["completed", "run_workflow"]],
      completed,
      failed,
      completed,
      completed,
      completed,
      [
        ["evaluating", "unknown"],
        ["refused", "unknown"],
      ],
    ]);
    expect(final[5]?.[0]?.call).toBe(waiting[5]?.[0]?.call);
    expect(final[5]?.slice(0, waiting[5]?.length)).toEqual(waiting[5]);
    const starts = records(monitor).filter(
      (event) =>
        event.subject === "task" && event.relation === "workflow" && event.phase === "started",
    );
    expect(starts).toHaveLength(2);
    expect(new Set(starts.map(({ task }) => task)).size).toBe(2);
    assertPublic(monitor);
  }
  return {
    toolCalls: toolCalls?.map((call) => ({ ...call, result: call.result.replaceAll(root, "~") })),
    apiCalls,
    usageTotal,
    cost,
    effects: fixture.effects(),
    durable: fixture.durable(),
    spend: fixture.spend(),
  };
}

it.each([false, true])(
  "preserva consultas, trabalho e consumo com histórico ao vivo %s",
  async (hasTail) => {
    const observed = await exercise(hasTail, true);
    const baseline = await exercise(hasTail, false);
    expect(observed).toEqual(baseline);
  },
  25_000,
);

it("mantém opacos os despachos que substituem as consultas", async () => {
  const { fixture, monitor } = setup(true, true);
  if (!monitor) throw new Error("falta Watch em outro processo");
  let substituted = 0;
  await fixture.run(
    [answer(["workflow_templates", {}], ["workflow_status", { run_id: runId }]), answer()],
    {
      override: {
        workflow_templates: () => {
          substituted++;
          return toolResult(undefined, { value: hidden });
        },
        workflow_status: () => {
          substituted++;
          return toolError(hidden);
        },
      },
    },
  );
  expect(substituted).toBe(2);
  expect(sequences(await waitForCalls(monitor, 2))).toEqual([
    [...admitted, ["returned", "unknown"]],
    [...admitted, ["returned", "unknown"]],
  ]);
  assertPublic(monitor);
}, 12_000);
