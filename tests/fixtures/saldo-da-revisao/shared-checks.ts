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
    expect(env.account.measuredDenial(scope)).toBe("budget");

    env.advance(1_000);
    const successor = env.lease("successor");
    spend(env, 90, 65, successor);
    const reopened = env.open().account;
    expect(reopened.snapshot(second)).toMatchObject({ workflowCap: 75 });
    expect(reopened.reserve(second, successor, "reviewer", { ...ten, tokens: 5 })).toEqual({
      denial: "budget",
    });
  });
});
