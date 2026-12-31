import { describe, expect, it, vi } from "vitest";

import { Budget } from "../src/workflow/budget.js";
import { MAX_ROUTE_PIVOTS_PER_RUN, pivotResume } from "../src/workflow/route-override.js";
import { Node, WorkflowSpec } from "../src/workflow/types.js";
import { buildResumeIdentity, type ResumeIdentity } from "../src/workflow/resume-identity.js";
import {
  compareResumeIdentities as compare,
  type ResumeApproval,
} from "../src/workflow/resume-comparison.js";

// Qualquer dependência executável capaz de inferir ou despachar falha já no import.
vi.mock("../src/workflow/engine.js", () => {
  throw new Error("unexpected workflow dispatch");
});
vi.mock("../src/conversation/runtime.js", () => {
  throw new Error("unexpected inference");
});

const marker = "private-marker";
const runId = marker + "-run";

function step(id: string, dependsOn: readonly string[] = []) {
  return {
    stepId: id,
    childId: marker + "-child-" + id,
    attempt: 1,
    obligation: marker + "-goal-" + id,
    operation: "call",
    tool: "write_file",
    parameters: { content: marker, messages: [1, 2] },
    destination: marker + "/" + id,
    permissions: ["write"],
    dependsOn,
    route: { provider: "local", model: "small" },
  };
}

const a = step("a");
const b = step("b", ["a"]);
const c = step("c", ["b"]);
const d = step("d");
const plan = { version: 1, runId, steps: [a, b, c, d], completions: [] };
const completion = (s = a) => ({
  runId,
  stepId: s.stepId,
  childId: s.childId,
  attempt: s.attempt,
  evidence: marker + "-material-" + s.stepId,
});

function read(raw: string): ResumeIdentity {
  const result = buildResumeIdentity(raw);
  if (!result.ok) throw new Error(result.reason);
  return result.identity;
}

function identity(patch: Record<string, unknown> = {}) {
  return read(JSON.stringify({ ...plan, ...patch }));
}

function change(patch: Record<string, unknown>) {
  return identity({ steps: [{ ...a, ...patch }, b, c, d] });
}

function withToken(token: string) {
  return JSON.stringify(plan).replace('"messages":[1,2]', '"messages":' + token);
}

function approval(
  before: ResumeIdentity,
  after: ResumeIdentity,
  field: "route" | "evidence",
): ResumeApproval {
  const first = before.steps[0];
  const next = after.steps[0];
  if (!first || !next) throw new Error("missing step");
  return {
    runId: before.runId,
    stepId: first.stepId,
    from: first[field],
    to: next[field],
    ...(field === "route"
      ? ({ field, source: "operator" } as const)
      : ({ field, source: "new_evidence" } as const)),
  };
}

function reject(raw: unknown, reason?: string) {
  const result = buildResumeIdentity(raw);
  expect(result).toMatchObject({ ok: false, ...(reason ? { reason } : {}) });
  expect(JSON.stringify(result)).not.toContain(marker);
}

describe("identidade na retomada #1309", () => {
  it("preserva ordem planejada, associa conclusões independentes ao filho e ordena só conjuntos", () => {
    const joint = step("c", ["a", "d"]);
    const before = identity({ steps: [a, d, joint], completions: [completion(a), completion(d)] });
    const after = identity({
      steps: [
        { ...a, parameters: { messages: [1, 2], content: marker } },
        d,
        { ...joint, dependsOn: ["d", "a"] },
      ],
      completions: [completion(d), completion(a)],
    });
    expect(after).toEqual(before);
    expect(compare(before, after)).toMatchObject({
      status: "equivalent",
      changes: [],
      affected: [],
    });
    expect(
      compare(
        before,
        identity({ steps: [d, a, joint], completions: [completion(d), completion(a)] }),
      ),
    ).toMatchObject({
      status: "diverged",
      changes: [{ field: "order" }, { field: "order" }],
    });
    expect(
      compare(identity(), change({ parameters: { ...a.parameters, messages: [2, 1] } })),
    ).toMatchObject({
      status: "diverged",
      changes: [{ field: "parameters" }],
    });
  });

  it("vincula run e etapa, sem atribuir a troca de identificador ao ramo independente", () => {
    const original = identity();
    expect(compare(original, identity({ runId: "other" }))).toMatchObject({
      status: "diverged",
      changes: [{ field: "runId" }],
      affected: original.steps.map((s) => s.stepId),
    });
    const renamed = identity({ steps: [{ ...a, stepId: "x" }, { ...b, dependsOn: ["x"] }, c, d] });
    const result = compare(original, renamed);
    expect(result.status).toBe("diverged");
    expect(result.changes.map((x) => x.field)).toEqual(
      expect.arrayContaining(["stepId", "dependsOn"]),
    );
    expect(result.affected).not.toContain(original.steps[3]?.stepId);
    const dropped = compare(original, identity({ steps: [d] }));
    expect(dropped.affected).toEqual(original.steps.slice(0, 3).map((s) => s.stepId));
  });

  it.each([
    ["childId", "other"],
    ["attempt", 2],
    ["obligation", "other"],
    ["operation", "agent"],
    ["tool", "send"],
    ["parameters", { content: "other" }],
    ["destination", "elsewhere"],
    ["permissions", ["read"]],
    ["dependsOn", ["d"]],
    ["route", { model: "new" }],
  ] as const)("detecta %s e somente sua cadeia dependente", (field, value) => {
    const before = identity();
    const result = compare(before, change({ [field]: value }));
    expect(result).toMatchObject({
      status: "diverged",
      changes: [{ field, source: null }],
      affected: before.steps.slice(0, 3).map((s) => s.stepId),
    });
  });

  it("preserva números do protocolo, chaves especiais e tipos sem colisões", () => {
    const different = [
      ["9007199254740992", "9007199254740993"],
      ["1", "1.0"],
      ["-0.0", "0.0"],
      ["1.0", '{"value":1}'],
      ['{"__proto__":1}', "{}"],
      ['"1"', "1"],
    ];
    for (const [x, y] of different) {
      expect(compare(read(withToken(String(x))), read(withToken(String(y)))).status).toBe(
        "diverged",
      );
    }
    expect(read(withToken('{"10":1e0,"2":false}'))).toEqual(
      read(withToken('{"2":false,"10":1.00}')),
    );
  });

  it("recusa duplicatas decodificadas, números degradados e entrada não canônica do host", () => {
    reject(JSON.parse(withToken("9007199254740993")), "raw_required");
    reject(plan, "raw_required");
    for (const token of [
      '{"x":1,"\\u0078":2}',
      "NaN",
      "Infinity",
      "-Infinity",
      "1e400",
      "1e-500",
      "1.00000000000000001",
      "9007199254740993.0",
      "01",
      "true false",
      "\u00a00",
      '{"x":1,}',
    ]) {
      reject(withToken(token));
    }
    reject(JSON.stringify(plan).replace('"version":1', '"version":2,"version":1'), "duplicate_key");
    reject(JSON.stringify({ ...plan, version: 2 }), "version");
    reject(JSON.stringify({ ...plan, approved: true }));
    reject(
      JSON.stringify({ ...plan, steps: [{ ...a, route: { model: "x", permissions: ["write"] } }] }),
    );
  });

  it("limita bytes, profundidade, números, etapas e conclusões antes da comparação", () => {
    reject(withToken(JSON.stringify("é".repeat(65536))), "limit");
    reject(withToken("[".repeat(10000) + "0" + "]".repeat(10000)), "limit");
    reject(withToken("1".repeat(257)), "limit");
    const steps = Array.from({ length: 64 }, (_, i) => step(String(i)));
    expect(identity({ steps }).steps).toHaveLength(64);
    reject(JSON.stringify({ ...plan, steps: [...steps, d] }), "limit");
    reject(
      JSON.stringify({ ...plan, completions: Array.from({ length: 65 }, () => completion()) }),
      "limit",
    );
  });

  it("rejeita ciclos, referências ausentes, colisões e conclusões em ordem impossível", () => {
    for (const [steps, reason] of [
      [[{ ...a, dependsOn: ["c"] }, b, c], "cycle"],
      [[a, c], "missing_reference"],
      [[a, a], "collision"],
      [[a, { ...d, childId: a.childId }], "collision"],
      [[a, { ...b, dependsOn: ["a", "a"] }], "collision"],
    ] as const)
      reject(JSON.stringify({ ...plan, steps }), reason);
    for (const completions of [
      [completion(), completion()],
      [completion(b), completion(a)],
      [completion(step("absent"))],
      ...[{ runId: "other" }, { childId: d.childId }, { attempt: 2 }, { evidence: null }].map(
        (p) => [{ ...completion(), ...p }],
      ),
    ])
      reject(JSON.stringify({ ...plan, completions }));
    for (const patch of [
      { attempt: 0 },
      { attempt: 1.5 },
      { childId: "" },
      { obligation: null },
      { permissions: undefined },
    ])
      reject(JSON.stringify({ ...plan, steps: [{ ...a, ...patch }] }));
  });

  it("limita a autorização à transição exata e mantém o pivô e o orçamento no host", () => {
    const budget = new Budget({ tokenBudget: 1 });
    budget.chargeTokens(1, 0);
    const spec = new WorkflowSpec({
      meta: {},
      inputs: {},
      schemas: {},
      nodes: [new Node(a.stepId, "agent", a.route)],
    });
    const options = { resumeRunId: runId, routeOverride: { model: "new" }, tiers: {} };
    const pivot = pivotResume(spec, options, null);
    if (!pivot.ok || !pivot.override?.channel) throw new Error("expected an explicit route");
    const before = identity();
    const after = change({ route: pivot.spec.node(a.stepId)?.fields });
    const grant = {
      ...approval(before, after, "route"),
      field: "route",
      source: pivot.override.channel,
    } as const;
    expect(compare(before, after, [grant])).toMatchObject({
      status: "adapted",
      changes: [{ field: "route", source: "operator" }],
      affected: before.steps.slice(0, 3).map((s) => s.stepId),
    });
    expect(compare(before, after, [{ ...grant, source: "route_envelope" }]).status).toBe("adapted");
    for (const field of ["runId", "stepId", "from", "to"])
      expect(compare(before, after, [{ ...grant, [field]: before.steps[3]?.stepId }]).status).toBe(
        "diverged",
      );
    expect(
      compare(change({ attempt: 2 }), change({ attempt: 2, route: { ...a.route, model: "new" } }), [
        grant,
      ]).status,
    ).toBe("diverged");
    const unpinned = change({ route: null });
    expect(compare(unpinned, after, [approval(unpinned, after, "route")]).status).toBe("diverged");
    expect(
      pivotResume(spec, options, {
        pivots: Array.from({ length: MAX_ROUTE_PIVOTS_PER_RUN }, () => options.routeOverride),
        pauseReason: null,
        checkpoint: null,
      }).ok,
    ).toBe(false);
    expect(budget.tokensExhausted).toBe(true);
    expect(budget.lifetimeRemaining).toBe(1000);
  });

  it("exige evidência nova do host e recusa autorização transplantada ou apagamento", () => {
    const before = identity();
    const after = identity({ completions: [completion()] });
    const grant = approval(before, after, "evidence");
    expect(compare(before, after).status).toBe("diverged");
    expect(compare(before, after, [grant])).toMatchObject({
      status: "adapted",
      changes: [{ field: "evidence", source: "new_evidence" }],
    });
    const next = identity({ completions: [{ ...completion(), evidence: "v2" }] });
    expect(compare(after, next, [approval(after, next, "evidence")]).status).toBe("adapted");
    expect(compare(after, before, [approval(after, before, "evidence")]).status).toBe("diverged");
    const foreign = identity({
      runId: "foreign",
      completions: [{ ...completion(), runId: "foreign" }],
    });
    expect(
      compare(before, after, [{ ...grant, to: foreign.steps[0]?.evidence ?? null }]).status,
    ).toBe("diverged");
  });

  it("duas adaptações exigem duas justificativas, e nenhuma absolve outra alteração", () => {
    const before = identity();
    const edited = { ...a, route: { model: "new" } };
    const candidate = (patch: Record<string, unknown>) =>
      identity({ steps: [{ ...edited, ...patch }, b, c, d], completions: [completion()] });
    const after = candidate({});
    const grants = Object.freeze([
      approval(before, after, "route"),
      approval(before, after, "evidence"),
    ]);
    expect(compare(before, after, grants.slice(0, 1)).status).toBe("diverged");
    expect(compare(before, after, grants).status).toBe("adapted");
    for (const patch of [
      { destination: "other" },
      { permissions: [] },
      { tool: "other" },
      { parameters: { approved: true, ...grants[0] } },
    ]) {
      const result = compare(before, candidate(patch), grants);
      expect(result.status).toBe("diverged");
      expect(result.changes.map((x) => x.field)).toContain(Object.keys(patch)[0]);
    }
  });

  it("recusa um registro ausente, degradado ou incompatível mesmo quando os dois coincidem", () => {
    const before = identity();
    for (const invalid of [
      null,
      { ...before, version: 2 },
      { ...before, steps: [] },
      JSON.parse(JSON.stringify(before)) as unknown,
    ]) {
      expect(compare(invalid, invalid).status).toBe("insufficient");
      expect(compare(before, invalid).status).toBe("insufficient");
    }
    const after = change({ route: { model: "next" } });
    const grant = approval(before, after, "route");
    expect(compare(before, after, [grant, grant]).status).toBe("insufficient");
    expect(
      compare(
        before,
        after,
        Array.from({ length: 129 }, () => grant),
      ).status,
    ).toBe("insufficient");
  });

  it("não lê callbacks nem aceita fontes de autorização trocadas ou obsoletas", () => {
    const before = identity();
    const after = change({ route: { model: "other" } });
    const grant = approval(before, after, "route");
    const access = vi.fn(() => "operator");
    const accessor = Object.defineProperty({ ...grant }, "source", { get: access });
    const proxy = new Proxy(grant, { get: access });
    for (const bad of [
      accessor,
      proxy,
      { ...grant, source: "new_evidence" },
      { ...grant, stepId: null },
      { ...grant, extra: marker },
    ]) {
      expect(compare(before, after, [bad as ResumeApproval]).status).toBe("insufficient");
    }
    expect(access).not.toHaveBeenCalled();
    expect(
      compare(
        change({ tool: "different" }),
        change({ tool: "different", route: { model: "other" } }),
        [grant],
      ).status,
    ).toBe("diverged");
    // Nem mesmo uma cópia literal do aval nos argumentos autoriza a troca de rota.
    const parameters = { ...a.parameters, approvals: [grant] };
    expect(
      compare(change({ parameters }), change({ parameters, route: { model: "other" } })).status,
    ).toBe("diverged");
  });

  it("não despacha nem infere, é determinista, imutável e não vaza materiais no diagnóstico", () => {
    const access = vi.fn();
    reject({
      toJSON: access,
      get steps() {
        return access() as unknown;
      },
    });
    const before = identity({ steps: [step(marker)] });
    const after = identity({ steps: [{ ...step(marker), permissions: [marker + "-token"] }] });
    const result = compare(before, after);
    expect(compare(before, after)).toEqual(result);
    expect(before).toEqual(identity({ steps: [step(marker)] }));
    for (const item of [
      before,
      before.steps,
      before.steps[0],
      before.steps[0]?.dependsOn,
      result,
      result.affected,
      result.changes,
      result.changes[0],
    ])
      expect(Object.isFrozen(item)).toBe(true);
    expect(JSON.stringify({ before, after, result })).not.toContain(marker);
    expect(access).not.toHaveBeenCalled();
  });
});
