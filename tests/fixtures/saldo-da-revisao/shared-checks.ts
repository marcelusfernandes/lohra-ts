import { describe, expect, it } from "vitest";

import {
  completed,
  configuration,
  empty,
  id,
  quote,
  scope,
  sends,
  setup,
  worker,
} from "./context.js";

const second = { ...scope, taskId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" };
const ten = { ...quote, tokens: 10 };
type Environment = ReturnType<typeof setup>;

function spend(
  env: Environment,
  cap: number,
  tokens: number,
  owner = env.owner,
  runId = scope.runId,
) {
  expect(
    env.workflow.putRunSpend(runId, cap, tokens, 0, 0, 0, 0, { ...owner, now: env.now() / 1_000 }),
  ).toBe(true);
}

describe("teto de tokens do fluxo compartilhado", () => {
  it("preserva o débito de outra tarefa após reabrir com nova posse e aceita igualdade no teto", () => {
    const env = setup();
    spend(env, 75, 60);
    env.account.initialize(scope, env.owner, configuration, empty);
    env.account.initialize(second, env.owner, configuration, empty);
    const first = id(env.account.reserve(scope, env.owner, "reviewer", ten));
    expect(env.account.send(scope, env.owner, first)).toBeNull();
    env.account.settle(scope, env.owner, first, { ...completed, measurement: ten });

    env.advance(1_000);
    const successor = env.lease("successor");
    const reopened = env.open().account;
    expect(reopened.reserve(second, successor, "reviewer", ten)).toEqual({ denial: "budget" });
    const exact = { ...ten, tokens: 5 };
    const last = id(reopened.reserve(second, successor, "reviewer", exact));
    expect(reopened.send(second, successor, last)).toBeNull();
    reopened.settle(second, successor, last, { ...completed, measurement: exact });
    expect(reopened.reserve(scope, successor, "reviewer", quote)).toEqual({ denial: "budget" });
  });

  it("arbitra reservas concorrentes em tarefas distintas do mesmo fluxo", async () => {
    const env = setup();
    spend(env, 62, 60);
    for (const task of [scope, second])
      env.account.initialize(task, env.owner, configuration, empty);
    const children = [worker(env), worker(env, "complete", second.taskId)];
    expect(await Promise.all(children.map((child) => child.next()))).toEqual(["ready", "ready"]);
    for (const child of children) child.start();
    expect((await Promise.all(children.map((child) => child.next()))).sort()).toEqual([
      "completed",
      "denied:budget",
    ]);
    for (const child of children) expect(await child.finished()).toMatchObject({ code: 0 });
    expect(sends(env.sentPath)).toHaveLength(1);
  });

  it("reserva tokens antes do envio e libera a cota de outra tarefa apenas quando recusada", () => {
    const env = setup();
    spend(env, 75, 60);
    for (const task of [scope, second])
      env.account.initialize(task, env.owner, configuration, empty);
    const reserved = id(env.account.reserve(scope, env.owner, "reviewer", ten));
    const other = env.open().account;
    expect(other.reserve(second, env.owner, "reviewer", ten)).toEqual({ denial: "budget" });
    expect(env.account.refuse(scope, env.owner, reserved)).toBe(true);
    const sufficient = id(other.reserve(second, env.owner, "reviewer", ten));
    spend(env, 75, 66);
    expect(other.send(second, env.owner, sufficient)).toBe("budget");
    expect(other.snapshot(second)?.workflowAggregateTokenDebit).toBe(66);
  });

  it("conta histórico e conciliação comprovada uma vez para todos os participantes", () => {
    const env = setup();
    const { account, owner } = env;
    const shared = { ...empty, calls: 1, knownTokens: 30 };
    spend(env, 70, 30);
    for (const task of [scope, second]) account.initialize(task, owner, configuration, shared, 30);
    const twenty = { ...ten, tokens: 20 };
    const authored = id(account.reserve(scope, owner, "author", twenty));
    expect(account.send(scope, owner, authored)).toBeNull();
    account.settle(scope, owner, authored, { ...completed, measurement: twenty });
    spend(env, 70, 50);
    expect(account.reserve(second, owner, "reviewer", twenty)).toEqual({ denial: "budget" });
    account.confirmWorkflowAccounting(scope, owner, authored, 50);
    const reviewed = id(account.reserve(second, owner, "reviewer", twenty));
    expect(account.send(second, owner, reviewed)).toBeNull();
    account.settle(second, owner, reviewed, { ...completed, measurement: twenty });
    expect(env.open().account.snapshot(scope)?.workflowAggregateTokenDebit).toBe(70);
    expect(account.measuredDenial(scope, owner)).toBeNull();
    expect(account.reserve(scope, owner, "author", quote)).toEqual({ denial: "budget" });
  });

  it("mantém tetos de tarefa e fluxos distintos independentes", () => {
    const env = setup();
    const { account, owner } = env;
    const external = { ...scope, runId: "other-run" };
    const externalOwner = env.lease("other-owner", external.runId);
    spend(env, 75, 60);
    spend(env, 75, 60, externalOwner, external.runId);
    account.initialize(
      scope,
      owner,
      { ...configuration, tokens: { cap: 61, mode: "estimated" } },
      empty,
    );
    account.initialize(second, owner, { ...configuration, maxCalls: 1 }, empty);
    account.initialize(external, externalOwner, configuration, empty);

    expect(account.reserve(scope, owner, "reviewer", ten)).toEqual({ denial: "budget" });
    const first = id(account.reserve(second, owner, "reviewer", ten));
    expect(account.send(second, owner, first)).toBeNull();
    account.settle(second, owner, first, { ...completed, measurement: ten });
    expect(account.reserve(second, owner, "reviewer", quote)).toEqual({ denial: "budget" });
    const separate = id(account.reserve(external, externalOwner, "reviewer", ten));
    expect(account.send(external, externalOwner, separate)).toBeNull();
  });

  it("conserva o menor teto da verificação pós-medição em outra tarefa após troca de posse", () => {
    const env = setup();
    spend(env, 90, 30);
    env.account.initialize(scope, env.owner, configuration, empty);
    env.account.initialize(second, env.owner, configuration, empty);
    const attempt = id(env.account.reserve(scope, env.owner, "reviewer", { ...ten, tokens: 20 }));
    expect(env.account.send(scope, env.owner, attempt)).toBeNull();
    env.account.settle(scope, env.owner, attempt, {
      ...completed,
      measurement: { ...ten, tokens: 20 },
    });
    spend(env, 75, 65);
    expect(env.account.measuredDenial(scope, env.owner)).toBe("budget");

    env.advance(1_000);
    const successor = env.lease("successor");
    spend(env, 90, 65, successor);
    const reopened = env.open().account;
    expect(() => reopened.measuredDenial(scope, env.owner)).toThrow("REVIEW_OWNERSHIP");
    expect(reopened.measuredDenial(second, successor)).toBe("budget");
    expect(reopened.snapshot(second)).toMatchObject({
      workflowCap: 75,
      workflowAggregateTokenDebit: 85,
    });
    expect(reopened.reserve(second, successor, "reviewer", { ...ten, tokens: 5 })).toEqual({
      denial: "budget",
    });
  });
});
