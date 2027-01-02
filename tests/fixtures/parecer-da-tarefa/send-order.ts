import { describe, expect, it } from "vitest";

import { completed, configuration, empty, id, scope, setup } from "../saldo-da-revisao/context.js";

const other = { ...scope, taskId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" };
const quote = { rounds: 1, tokens: 20, costMicros: 3 } as const;

describe("ordem persistida de início do parecer", () => {
  it.each([
    ["AB", "AB"],
    ["AB", "BA"],
    ["BA", "AB"],
    ["BA", "BA"],
  ])("ordena inícios %s e aceita o último mesmo com confirmações %s", (start, finish) => {
    const f = setup();
    f.account.initialize(scope, f.owner, configuration, empty);
    const secondConnection = f.open().account;
    const reservations = new Map([
      ["A", id(f.account.reserve(scope, f.owner, "reviewer", quote))],
      ["B", id(secondConnection.reserve(scope, f.owner, "reviewer", quote))],
    ]);
    const get = (key: string | undefined) => {
      const item = reservations.get(key ?? "");
      if (!item) throw new Error("missing test reservation");
      return item;
    };
    const first = get(start[0]);
    const last = get(start[1]);
    const order = f.connection.database
      .prepare("SELECT start_order FROM workflow_review_reservations WHERE id = ?")
      .pluck();
    expect(order.get(first)).toBeNull();
    expect(order.get(last)).toBeNull();
    expect(secondConnection.send(scope, f.owner, first)).toBeNull();
    expect(f.account.send(scope, f.owner, last)).toBeNull();

    const afterReopen = f.open().account;
    for (const [index, key] of [finish[0], finish[1]].entries()) {
      afterReopen.confirmSend(scope, f.owner, get(key));
      afterReopen.settle(scope, f.owner, get(key), {
        ...completed,
        measurement: { tokens: 12 + index, costMicros: 3 },
      });
    }
    expect(afterReopen.reviewDecision(scope, f.owner, first)).toBe("stale");
    expect(afterReopen.reviewDecision(scope, f.owner, last)).toBeNull();
    expect(order.get(first)).toBe(1n);
    expect(order.get(last)).toBe(2n);
    expect(f.account.snapshot(scope)).toMatchObject({
      reviewer: { calls: 2, rounds: 2, knownTokens: 25 },
      confirmedSends: 2,
      inFlight: 0,
    });
  });

  it("preserva parecer com reserva recusada ou autoria de outra tarefa", () => {
    const f = setup();
    f.account.initialize(scope, f.owner, configuration, empty);
    f.account.initialize(other, f.owner, configuration, empty);
    const second = f.open().account;
    const review = id(f.account.reserve(scope, f.owner, "reviewer", quote));
    expect(second.send(scope, f.owner, review)).toBeNull();
    f.account.settle(scope, f.owner, review, completed);

    const reserved = id(second.reserve(scope, f.owner, "author", { ...quote, rounds: 0 }));
    expect(f.account.reviewDecision(scope, f.owner, review)).toBeNull();
    const independent = id(second.reserve(other, f.owner, "author", { ...quote, rounds: 0 }));
    expect(f.account.send(other, f.owner, independent)).toBeNull();
    expect(second.reviewDecision(scope, f.owner, review)).toBeNull();
    const query = f.connection.database
      .prepare("SELECT start_order FROM workflow_review_reservations WHERE id = ?")
      .pluck();
    expect(query.get(independent)).toBe(1n);
    expect(
      f.workflow.putRunSpend(scope.runId, 4, 0, 0, 0, 0, 0, { ...f.owner, now: f.now() / 1000 }),
    ).toBe(true);
    expect(second.send(scope, f.owner, reserved)).toBe("budget");
    expect(query.get(reserved)).toBeNull();
    expect(f.account.refuse(scope, f.owner, reserved)).toBe(true);
    second.settle(other, f.owner, independent, completed);
    expect(second.reviewDecision(scope, f.owner, review)).toBeNull();
    expect(second.snapshot(scope)).toMatchObject({
      used: { calls: 1, rounds: 1 },
      workflowAggregateTokenDebit: 4,
      inFlight: 0,
    });
  });

  it("conserva débitos legados e só aplica um parecer com início atestado depois da migração", () => {
    const f = setup();
    f.account.initialize(scope, f.owner, configuration, empty);
    const legacy = id(f.account.reserve(scope, f.owner, "reviewer", quote));
    expect(f.account.send(scope, f.owner, legacy)).toBeNull();
    f.account.settle(scope, f.owner, legacy, completed);
    const inventory = (connection: typeof f.connection) =>
      connection.database
        .prepare("SELECT name FROM pragma_table_info('workflow_review_reservations') ORDER BY cid")
        .pluck()
        .all();
    const freshColumns = inventory(f.connection);
    if (freshColumns.includes("start_order"))
      f.connection.database.exec(
        "ALTER TABLE workflow_review_reservations DROP COLUMN start_order",
      );
    f.connection.close();

    const { account, connection } = f.open();
    expect(inventory(connection)).toEqual(freshColumns);
    expect(freshColumns.slice(-2)).toEqual(["workflow_accounted_through", "start_order"]);
    expect(account.reviewDecision(scope, f.owner, legacy)).toBe("stale");
    expect(
      connection.database
        .prepare("SELECT start_order FROM workflow_review_reservations WHERE id = ?")
        .get(legacy),
    ).toMatchObject({ start_order: null });
    expect(account.snapshot(scope)).toMatchObject({ reviewer: { calls: 1, knownTokens: 2 } });
    const current = id(account.reserve(scope, f.owner, "reviewer", quote));
    expect(account.send(scope, f.owner, current)).toBeNull();
    account.settle(scope, f.owner, current, completed);
    expect(account.reviewDecision(scope, f.owner, current)).toBeNull();
    expect(account.reviewDecision(scope, f.owner, legacy)).toBe("stale");
    expect(account.snapshot(scope)).toMatchObject({ reviewer: { calls: 2, knownTokens: 4 } });
  });
});
