import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import type { ReviewLimits, ReviewSpend } from "../src/review/budget-isolated.js";
import { openStateDatabase } from "../src/state/connection.js";
import { LockRepository } from "../src/state/locks.js";
import {
  ReviewBudgetRepository,
  type ReviewAdmission,
  type ReviewScope,
  type ReviewSettlement,
} from "../src/state/review-budget.js";
import { WorkflowRepository } from "../src/state/workflow-repository.js";

const empty: ReviewSpend = {
  calls: 0,
  rounds: 0,
  knownTokens: 0,
  estimatedCostMicros: 0,
  callsWithoutTokens: 0,
  callsWithoutCost: 0,
};
const initialMs = 1_000_000;
const configuration: ReviewLimits = {
  maxCalls: 5,
  maxRounds: 5,
  maxInFlight: 3,
  deadlineMs: initialMs + 90_000,
};
const scope = { runId: "run", taskId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" };
const quote = { rounds: 1, tokens: 2, costMicros: 3 } as const;
const completed: ReviewSettlement = {
  outcome: "completed",
  confirmed: true,
  measurement: { tokens: 2, costMicros: 3 },
};
const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const action of cleanup.splice(0).reverse()) action();
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "lohra-saldo-da-revisao-"));
  cleanup.push(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const path = join(root, "state.db");
  let now = initialMs;
  const open = () => {
    const connection = openStateDatabase(path, { environment: {} });
    const { database } = connection;
    cleanup.push(() => {
      if (database.open) connection.close();
    });
    return {
      connection,
      account: new ReviewBudgetRepository(database, () => now),
      locks: new LockRepository(database),
      workflow: new WorkflowRepository(database),
    };
  };
  const setup = open();
  const lease = (holder: string, runId = scope.runId) => {
    const fence = setup.locks.acquireRunLease(runId, holder, now / 1_000, 1);
    if (fence === null) throw new Error("test must own the run");
    return { holder, fence };
  };
  const owner = lease("owner");
  return {
    ...setup,
    owner,
    open,
    lease,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    path,
    sentPath: join(root, "sent.txt"),
  };
}

function id(result: ReviewAdmission): string {
  if ("denial" in result) throw new Error(`unexpected denial: ${result.denial}`);
  return result.id;
}

function worker(env: ReturnType<typeof setup>, mode = "complete") {
  const fixture = fileURLToPath(
    new URL("./fixtures/saldo-da-revisao/local-executor.ts", import.meta.url),
  );
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      fixture,
      env.path,
      env.sentPath,
      scope.taskId,
      env.owner.holder,
      String(env.owner.fence),
      String(env.now()),
      mode,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  cleanup.push(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  child.stdin.on("error", (error) => {
    child.emit("error", error);
  });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once("close", (code, signal) => {
        resolve({ code, signal });
      });
      child.once("error", reject);
    },
  );
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (part: string) => {
    stderr += part;
  });
  return {
    pid: child.pid,
    start: () => child.stdin.end("go\n"),
    next: async () => {
      const line = await output.next();
      if (line.done) throw new Error(`local executor closed: ${stderr}`);
      return line.value;
    },
    async finished() {
      return { ...(await closed), stderr };
    },
    async stop() {
      child.kill("SIGKILL");
      return this.finished();
    },
  };
}

function sends(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
}

describe("saldo durável da revisão", () => {
  it("arbitra a última chamada entre dois processos com conexões reais", async () => {
    const env = setup();
    env.account.initialize(scope, env.owner, { ...configuration, maxCalls: 1 }, empty);
    const contenders = [worker(env), worker(env)];
    expect(contenders[0]?.pid).not.toBe(contenders[1]?.pid);
    expect(await Promise.all(contenders.map((child) => child.next()))).toEqual(["ready", "ready"]);
    for (const child of contenders) child.start();

    expect((await Promise.all(contenders.map((child) => child.next()))).sort()).toEqual([
      "completed",
      "denied:budget",
    ]);
    for (const child of contenders) {
      expect(await child.finished()).toEqual({ code: 0, signal: null, stderr: "" });
    }
    expect(sends(env.sentPath)).toHaveLength(1);
    expect(
      sends(env.sentPath)
        .map(Number)
        .every((pid) => contenders.some((child) => child.pid === pid)),
    ).toBe(true);
    expect(env.open().account.snapshot(scope)).toMatchObject({
      used: { calls: 1, rounds: 1, knownTokens: 2, estimatedCostMicros: 3 },
      inFlight: 0,
    });
  });

  it.each([
    ["before", "reserved", 0],
    ["gap", "admitted", 0],
    ["after", "admitted", 1],
    ["measured", "admitted", 1],
  ] as const)("reabre o saldo após eliminar o executor em %s", async (mode, phase, sendCount) => {
    const env = setup();
    env.account.initialize(scope, env.owner, { ...configuration, maxCalls: 1 }, empty);
    const external = worker(env, mode);
    expect(await external.next()).toBe("ready");
    external.start();
    const line = await external.next();
    const [milestone, reservation] = line.split(":");
    expect(milestone).toBe(phase);
    expect(reservation).toBeDefined();
    if (reservation === undefined) throw new Error("missing reservation");
    expect(await external.stop()).toMatchObject({ signal: "SIGKILL" });
    expect(sends(env.sentPath)).toHaveLength(sendCount);
    const reopened = env.open().account;
    if (mode === "before") {
      expect(reopened.snapshot(scope)).toMatchObject({ used: { calls: 0 }, inFlight: 1 });
    }
    env.advance(1_000);
    expect(() => {
      reopened.settle(scope, env.owner, reservation, completed);
    }).toThrow("REVIEW_OWNERSHIP");
    const next = env.lease("owner");
    expect(next.fence).toBeGreaterThan(env.owner.fence);
    expect(() => reopened.send(scope, env.owner, reservation)).toThrow("REVIEW_OWNERSHIP");
    expect(() => reopened.send(scope, next, reservation)).toThrow("REVIEW_RESERVATION");
    if (mode === "before") {
      expect(reopened.snapshot(scope)).toMatchObject({
        used: { calls: 0 },
        inFlight: 0,
        unconfirmed: 0,
      });
      expect(reopened.reserve(scope, next, "reviewer", quote)).toHaveProperty("id");
    } else {
      expect(() => {
        reopened.settle(scope, next, reservation, completed);
      }).toThrow("REVIEW_RESERVATION");
      expect(reopened.reserve(scope, next, "reviewer", quote)).toEqual({ denial: "budget" });
      expect(reopened.snapshot(scope)).toMatchObject({
        used: {
          calls: 1,
          rounds: 1,
          knownTokens: mode === "measured" ? 2 : 0,
          callsWithoutTokens: mode === "measured" ? 0 : 1,
          callsWithoutCost: 1,
        },
        confirmedSends: sendCount,
        inFlight: 1,
        unconfirmed: 1,
      });
    }
  });

  it("valida titular, geração e prazo da posse em cada mutação", () => {
    const env = setup();
    const { account, owner } = env;
    account.initialize(scope, owner, configuration, empty);
    const accepted = id(account.reserve(scope, owner, "author", quote));
    const refused = id(account.reserve(scope, owner, "reviewer", quote));
    expect(account.send(scope, owner, accepted)).toBeNull();

    for (const wrong of [
      { ...owner, holder: "other" },
      { ...owner, fence: owner.fence + 1 },
      { ...owner, fence: owner.fence - 1 },
    ]) {
      expect(() => {
        account.initialize(scope, wrong, configuration, empty);
      }).toThrow("REVIEW_OWNERSHIP");
      expect(() => account.reserve(scope, wrong, "reviewer", quote)).toThrow("REVIEW_OWNERSHIP");
      expect(() => account.send(scope, wrong, refused)).toThrow("REVIEW_OWNERSHIP");
      expect(() => account.refuse(scope, wrong, refused)).toThrow("REVIEW_OWNERSHIP");
      expect(() => {
        account.settle(scope, wrong, accepted, completed);
      }).toThrow("REVIEW_OWNERSHIP");
    }
    env.advance(1_000);
    expect(() => account.refuse(scope, owner, refused)).toThrow("REVIEW_OWNERSHIP");
    expect(() => {
      account.settle(scope, owner, accepted, completed);
    }).toThrow("REVIEW_OWNERSHIP");
  });

  it("distingue recusa, conclusão, falha, cancelamento e encerramento incerto", () => {
    const { account, owner, open } = setup();
    account.initialize(scope, owner, configuration, empty);
    const refused = id(account.reserve(scope, owner, "reviewer", quote));
    expect(account.snapshot(scope)).toMatchObject({ reserved: { calls: 1, rounds: 1, tokens: 2 } });
    expect(account.refuse(scope, owner, refused)).toBe(true);
    expect(account.refuse(scope, owner, refused)).toBe(false);
    expect(() => account.send(scope, owner, refused)).toThrow("REVIEW_RESERVATION");
    expect(account.snapshot(scope)).toMatchObject({ used: empty, inFlight: 0, unconfirmed: 0 });

    for (const settlement of [
      completed,
      { outcome: "failed", confirmed: true, measurement: { tokens: 4, costMicros: null } },
      { outcome: "cancelled", confirmed: true, measurement: { tokens: null, costMicros: 5 } },
      { outcome: "failed", confirmed: false, measurement: { tokens: 7, costMicros: 11 } },
    ] as const) {
      const reservation = id(account.reserve(scope, owner, "reviewer", quote));
      expect(account.send(scope, owner, reservation)).toBeNull();
      expect(() => account.send(scope, owner, reservation)).toThrow("REVIEW_RESERVATION");
      account.settle(scope, owner, reservation, settlement);
      open().account.settle(scope, owner, reservation, settlement);
      expect(() => {
        account.settle(scope, owner, reservation, {
          ...settlement,
          outcome: "completed",
          confirmed: true,
          measurement: { tokens: 999, costMicros: 999 },
        });
      }).toThrow("REVIEW_MEASUREMENT");
    }

    expect(open().account.snapshot(scope)).toMatchObject({
      used: {
        calls: 4,
        rounds: 4,
        knownTokens: 13,
        estimatedCostMicros: 19,
        callsWithoutTokens: 1,
        callsWithoutCost: 1,
      },
      inFlight: 1,
      unconfirmed: 1,
    });
    const outcomes = open()
      .connection.database.prepare(
        "SELECT outcome, confirmed FROM workflow_review_reservations ORDER BY rowid",
      )
      .all();
    expect(outcomes).toEqual([
      { outcome: "completed", confirmed: 1n },
      { outcome: "failed", confirmed: 1n },
      { outcome: "cancelled", confirmed: 1n },
      { outcome: "failed", confirmed: 0n },
    ]);
  });

  it("grava confirmações e dimensões conhecidas antes do encerramento sem somá-las duas vezes", () => {
    const { account, owner, open } = setup();
    account.initialize(scope, owner, configuration, empty);
    const reservation = id(account.reserve(scope, owner, "reviewer", quote));
    expect(() => {
      account.recordMeasurement(scope, owner, reservation, { tokens: 5, costMicros: null });
    }).toThrow("REVIEW_RESERVATION");
    expect(account.send(scope, owner, reservation)).toBeNull();
    account.confirmSend(scope, owner, reservation);
    account.confirmSend(scope, owner, reservation);
    account.recordMeasurement(scope, owner, reservation, { tokens: 5, costMicros: null });
    account.recordMeasurement(scope, owner, reservation, { tokens: 5, costMicros: null });
    expect(account.snapshot(scope)).toMatchObject({
      confirmedSends: 1,
      used: { calls: 1, knownTokens: 5 },
      reserved: { tokens: 0, costMicros: 3 },
      inFlight: 1,
    });
    expect(() => {
      account.settle(scope, owner, reservation, completed);
    }).toThrow("REVIEW_MEASUREMENT");
    const failed = {
      outcome: "failed",
      confirmed: false,
      measurement: { tokens: null, costMicros: 4 },
    } as const;
    open().account.settle(scope, owner, reservation, failed);
    account.settle(scope, owner, reservation, failed);
    expect(account.snapshot(scope)).toMatchObject({
      used: {
        calls: 1,
        knownTokens: 5,
        estimatedCostMicros: 4,
        callsWithoutTokens: 0,
        callsWithoutCost: 0,
      },
      inFlight: 1,
      unconfirmed: 1,
    });
    expect(account.reserve(scope, owner, "reviewer", quote)).toEqual({ denial: "unverifiable" });
  });

  it.each([false, true])("distingue os débitos iguais sob teto de 75, comprovados=%s", (linked) => {
    const env = setup();
    const { account, owner, workflow } = env;
    const workflowSpend = (tokens: number) =>
      workflow.putRunSpend(scope.runId, 75, tokens, 0, 0, 0, 0, {
        ...owner,
        now: env.now() / 1_000,
      });
    expect(workflowSpend(30)).toBe(true);
    account.initialize(scope, owner, configuration, { ...empty, calls: 1, knownTokens: 30 }, 30);
    const measured = { rounds: 1, tokens: 20, costMicros: 0 } as const;
    const author = id(account.reserve(scope, owner, "author", measured));
    expect(account.send(scope, owner, author)).toBeNull();
    account.settle(scope, owner, author, { ...completed, measurement: measured });
    expect(workflowSpend(50)).toBe(true);
    const reopened = env.open().account;
    if (linked) {
      reopened.confirmWorkflowAccounting(scope, owner, author, 50);
      expect(reopened.snapshot(scope)).toMatchObject({ aggregateTokenDebit: 50 });
      const exact = id(reopened.reserve(scope, owner, "reviewer", measured));
      expect(reopened.send(scope, owner, exact)).toBeNull();
      reopened.settle(scope, owner, exact, { ...completed, measurement: measured });
      expect(env.open().account.snapshot(scope)).toMatchObject({ aggregateTokenDebit: 70 });
      return;
    }
    expect(reopened.snapshot(scope)).toMatchObject({ aggregateTokenDebit: 70 });
    expect(reopened.reserve(scope, owner, "reviewer", measured)).toEqual({ denial: "budget" });
    const underquote = id(reopened.reserve(scope, owner, "reviewer", { ...measured, tokens: 5 }));
    expect(reopened.send(scope, owner, underquote)).toBeNull();
    reopened.settle(scope, owner, underquote, { ...completed, measurement: measured });
    expect(reopened.snapshot(scope)).toMatchObject({ aggregateTokenDebit: 90 });
    expect(reopened.measuredDenial(scope)).toBe("budget");
  });

  it("retoma a conciliação interrompida e consome cada intervalo uma vez no fluxo", () => {
    const env = setup();
    const { account, owner, workflow } = env;
    const other = { ...scope, taskId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" };
    const prior = { ...empty, calls: 1, knownTokens: 30 };
    const usage = { rounds: 1, tokens: 20, costMicros: 0 } as const;
    const setWorkflow = (holder: typeof owner, cap: number, tokens: number) =>
      workflow.putRunSpend(scope.runId, cap, tokens, 0, 0, 0, 0, {
        ...holder,
        now: env.now() / 1_000,
      });
    expect(setWorkflow(owner, 75, 30)).toBe(true);
    expect(() => {
      account.initialize(scope, owner, configuration, prior, 31);
    }).toThrow("REVIEW_ACCOUNTING");
    for (const task of [scope, other]) account.initialize(task, owner, configuration, prior, 30);
    const chargeAuthor = (target: ReviewScope) => {
      const reservation = id(account.reserve(target, owner, "author", usage));
      expect(account.send(target, owner, reservation)).toBeNull();
      account.settle(target, owner, reservation, { ...completed, measurement: usage });
      return reservation;
    };
    const first = chargeAuthor(scope);
    const distinct = chargeAuthor(scope);
    const foreign = chargeAuthor(other);
    expect(setWorkflow(owner, 75, 50)).toBe(true);
    env.connection.database.exec(`
      CREATE TEMP TRIGGER interrupt_review_accounting BEFORE UPDATE OF workflow_accounted_through
      ON workflow_review_reservations
      BEGIN SELECT RAISE(ABORT, 'interrupted reconciliation'); END
    `);
    expect(() => {
      account.confirmWorkflowAccounting(scope, owner, first, 50);
    }).toThrow("interrupted reconciliation");

    env.advance(1_000);
    const next = env.lease("successor");
    const reopened = env.open().account;
    expect(reopened.snapshot(scope)).toMatchObject({ aggregateTokenDebit: 90, workflowCap: 75 });
    expect(() => {
      reopened.confirmWorkflowAccounting(scope, owner, first, 50);
    }).toThrow("REVIEW_OWNERSHIP");
    expect(() => {
      reopened.confirmWorkflowAccounting(scope, next, foreign, 50);
    }).toThrow("REVIEW_ACCOUNTING");
    expect(() => {
      reopened.confirmWorkflowAccounting(scope, next, first, 49);
    }).toThrow("REVIEW_ACCOUNTING");
    reopened.confirmWorkflowAccounting(scope, next, first, 50);
    expect(() => {
      reopened.confirmWorkflowAccounting(scope, next, distinct, 50);
    }).toThrow("REVIEW_ACCOUNTING");
    expect(() => {
      reopened.confirmWorkflowAccounting(other, next, foreign, 50);
    }).toThrow("REVIEW_ACCOUNTING");
    expect(setWorkflow(next, 200, 40)).toBe(true);

    const again = env.open().account;
    again.confirmWorkflowAccounting(scope, next, first, 50);
    expect(again.snapshot(scope)).toMatchObject({
      aggregateTokenDebit: 70,
      workflowTokenDebit: 50,
      workflowCap: 75,
    });
    expect(again.reserve(scope, next, "reviewer", usage)).toEqual({ denial: "budget" });
    expect(() => {
      again.confirmWorkflowAccounting(scope, next, first, 51);
    }).toThrow("REVIEW_ACCOUNTING");
    expect(setWorkflow(next, 200, 70)).toBe(true);
    again.confirmWorkflowAccounting(other, next, foreign, 70);
    expect(() => {
      again.confirmWorkflowAccounting(scope, next, distinct, 65);
    }).toThrow("REVIEW_ACCOUNTING");
  });

  it.each(["entrada", "saída"] as const)(
    "recusa célula legada inválida na %s antes de somar",
    (dimension) => {
      const env = setup();
      const { account, connection, owner } = env;
      account.initialize(
        scope,
        owner,
        { ...configuration, tokens: { cap: 60, mode: "estimated" } },
        empty,
      );
      const insert = connection.database.prepare(`
      INSERT INTO workflow_node_cost (run_id, content_hash, tokens_in, tokens_out) VALUES (?, ?, ?, ?)
    `);
      for (const [id, amount] of [
        ["positive", 50],
        ["negative", -40],
      ] as const) {
        insert.run(
          scope.runId,
          id,
          dimension === "entrada" ? amount : 0,
          dimension === "saída" ? amount : 0,
        );
      }
      expect(() => account.reserve(scope, owner, "reviewer", { ...quote, tokens: 20 })).toThrow(
        "REVIEW_STATE",
      );
    },
  );

  it("agrega conta do autor e do revisor com o gasto do fluxo apenas uma vez", () => {
    const env = setup();
    const { account, owner, workflow } = env;
    const previous = { ...empty, calls: 1, rounds: 1, knownTokens: 10, estimatedCostMicros: 9 };
    expect(
      workflow.putRunSpend(scope.runId, 20, 7, 3, 2, 1, 2, { ...owner, now: env.now() / 1_000 }),
    ).toBe(true);
    account.initialize(
      scope,
      owner,
      {
        ...configuration,
        tokens: { cap: 20, mode: "estimated" },
        costMicros: { cap: 16, mode: "estimated" },
      },
      previous,
      10,
    );
    const author = id(account.reserve(scope, owner, "author", { ...quote, rounds: 0 }));
    expect(account.send(scope, owner, author)).toBeNull();
    account.settle(scope, owner, author, completed);
    expect(
      workflow.putRunSpend(scope.runId, 20, 7, 5, 2, 1, 2, { ...owner, now: env.now() / 1_000 }),
    ).toBe(true);
    account.confirmWorkflowAccounting(scope, owner, author, 12);
    const review = id(
      account.reserve(scope, owner, "reviewer", { rounds: 1, tokens: 8, costMicros: 4 }),
    );
    expect(account.send(scope, owner, review)).toBeNull();
    account.settle(scope, owner, review, {
      ...completed,
      measurement: { tokens: 8, costMicros: 4 },
    });

    expect(env.open().account.snapshot(scope)).toMatchObject({
      author: { calls: 2, rounds: 1, knownTokens: 12, estimatedCostMicros: 12 },
      reviewer: { calls: 1, rounds: 1, knownTokens: 8, estimatedCostMicros: 4 },
      used: { calls: 3, rounds: 2, knownTokens: 20, estimatedCostMicros: 16 },
      workflowTokenDebit: 12,
    });
    expect(account.reserve(scope, owner, "author", { ...quote, rounds: 0 })).toEqual({
      denial: "budget",
    });
  });

  it.each([
    [{ maxCalls: 1 }, { ...empty, calls: 1 }, "budget"],
    [{ maxRounds: 1 }, { ...empty, calls: 1, rounds: 1 }, "budget"],
    [{ maxInFlight: 0 }, empty, "budget"],
    [{ deadlineMs: initialMs }, empty, "timeout"],
    [{ tokens: { cap: 3, mode: "estimated" } }, { ...empty, knownTokens: 2 }, "budget"],
    [{ costMicros: { cap: 3, mode: "estimated" } }, { ...empty, estimatedCostMicros: 1 }, "budget"],
    [
      { tokens: { cap: 100, mode: "estimated" } },
      { ...empty, calls: 1, callsWithoutTokens: 1 },
      "unverifiable",
    ],
    [
      { costMicros: { cap: 100, mode: "estimated" } },
      { ...empty, calls: 1, callsWithoutCost: 1 },
      "unverifiable",
    ],
    [{ tokens: { cap: 100, mode: "required" } }, empty, "unverifiable"],
    [{ costMicros: { cap: 100, mode: "required" } }, empty, "unverifiable"],
  ] as const)("aplica o limite agregado %j", (override, prior, denial) => {
    const { account, owner } = setup();
    account.initialize(scope, owner, { ...configuration, ...override }, prior);
    expect(account.reserve(scope, owner, "reviewer", quote)).toEqual({ denial });
    expect(account.snapshot(scope)).toMatchObject({ used: prior, inFlight: 0 });
  });

  it("compartilha vagas e estimativas ainda em aberto entre o autor e o revisor", () => {
    const { account, owner, open } = setup();
    account.initialize(
      scope,
      owner,
      {
        ...configuration,
        maxInFlight: 2,
        tokens: { cap: 5, mode: "estimated" },
        costMicros: { cap: 7, mode: "estimated" },
      },
      empty,
    );
    const author = id(
      account.reserve(scope, owner, "author", { rounds: 0, tokens: 4, costMicros: 4 }),
    );
    const second = open().account;
    expect(second.reserve(scope, owner, "reviewer", quote)).toEqual({ denial: "budget" });
    const reviewer = id(second.reserve(scope, owner, "reviewer", { ...quote, tokens: 1 }));
    expect(
      account.reserve(scope, owner, "author", { rounds: 0, tokens: 0, costMicros: 0 }),
    ).toEqual({ denial: "budget" });
    expect(second.snapshot(scope)).toMatchObject({
      reserved: { calls: 2, rounds: 1, tokens: 5, costMicros: 7 },
      used: empty,
      inFlight: 2,
    });
    expect(account.refuse(scope, owner, author)).toBe(true);
    expect(second.send(scope, owner, reviewer)).toBeNull();
    second.settle(scope, owner, reviewer, completed);
    expect(account.snapshot(scope)).toMatchObject({ inFlight: 0, used: { calls: 1, rounds: 1 } });
  });

  it("confere de novo o prazo e o gasto do autor imediatamente antes de enviar", () => {
    const env = setup();
    const { account, owner, workflow } = env;
    account.initialize(scope, owner, { ...configuration, deadlineMs: initialMs + 200 }, empty);
    const deadline = id(account.reserve(scope, owner, "reviewer", quote));
    const second = { ...scope, taskId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" };
    account.initialize(second, owner, configuration, empty);
    const tokenCap = id(account.reserve(second, owner, "reviewer", quote));
    expect(
      workflow.putRunSpend(scope.runId, 10, 9, 0, 0, 0, 0, { ...owner, now: env.now() / 1_000 }),
    ).toBe(true);
    env.advance(200);
    expect(account.send(scope, owner, deadline)).toBe("timeout");
    expect(account.send(second, owner, tokenCap)).toBe("budget");
    expect(account.refuse(scope, owner, deadline)).toBe(true);
    expect(account.refuse(second, owner, tokenCap)).toBe(true);
    expect(account.snapshot(scope)).toMatchObject({
      used: empty,
      inFlight: 0,
      workflowTokenDebit: 9,
    });
  });

  it("preserva estouro medido e piso anterior sem permitir ampliar o limite na reabertura", () => {
    const env = setup();
    const { account, owner, workflow } = env;
    const writeWorkflow = (cap: number, tokens: number) =>
      workflow.putRunSpend(scope.runId, cap, tokens, 0, 0, 0, 0, {
        ...owner,
        now: env.now() / 1_000,
      });
    expect(writeWorkflow(9, 4)).toBe(true);
    account.initialize(scope, owner, configuration, empty);
    const author = id(account.reserve(scope, owner, "author", quote));
    expect(account.send(scope, owner, author)).toBeNull();
    account.settle(scope, owner, author, completed);
    expect(writeWorkflow(9, 6)).toBe(true);
    account.confirmWorkflowAccounting(scope, owner, author, 6);
    const attempt = id(account.reserve(scope, owner, "reviewer", quote));
    expect(account.send(scope, owner, attempt)).toBeNull();
    account.settle(scope, owner, attempt, {
      ...completed,
      measurement: { tokens: 4, costMicros: 3 },
    });
    expect(writeWorkflow(90, 3)).toBe(true);
    const balance = env.open().account;
    expect(balance.snapshot(scope)).toMatchObject({
      workflowTokenDebit: 6,
      workflowCap: 9,
      used: { calls: 2, knownTokens: 6 },
    });
    expect(balance.measuredDenial(scope)).toBe("budget");
    expect(balance.reserve(scope, owner, "reviewer", quote)).toEqual({ denial: "budget" });
  });

  it("rejeita medições e limites inválidos e mantém a reserva recuperável", () => {
    const { account, owner } = setup();
    for (const invalid of [NaN, -1, 1.2, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => {
        account.initialize(scope, owner, { ...configuration, maxCalls: invalid }, empty);
      }).toThrow("REVIEW_LIMITS");
    }
    expect(() => {
      account.initialize(scope, owner, configuration, { ...empty, callsWithoutCost: 1 });
    }).toThrow("REVIEW_LIMITS");
    account.initialize(scope, owner, configuration, empty);
    expect(() => account.reserve(scope, owner, "author", { ...quote, tokens: -1 })).toThrow(
      "REVIEW_MEASUREMENT",
    );
    expect(() => account.reserve(scope, owner, "author", { ...quote, costMicros: NaN })).toThrow(
      "REVIEW_MEASUREMENT",
    );
    const attempt = id(account.reserve(scope, owner, "author", quote));
    expect(account.send(scope, owner, attempt)).toBeNull();
    expect(() => {
      account.settle(scope, owner, attempt, {
        ...completed,
        measurement: { tokens: -1, costMicros: 1 },
      });
    }).toThrow("REVIEW_MEASUREMENT");
    expect(account.snapshot(scope)).toMatchObject({ used: { calls: 1 }, inFlight: 1 });
    account.settle(scope, owner, attempt, completed);
    expect(account.snapshot(scope)).toMatchObject({ used: { knownTokens: 2 }, inFlight: 0 });
  });

  it("recusa nova revisão com zero rodadas e totais históricos com dimensões negativas", () => {
    const { account, owner, connection } = setup();
    account.initialize(scope, owner, { ...configuration, maxRounds: 0 }, empty);
    expect
      .soft(() => {
        account.reserve(scope, owner, "reviewer", { ...quote, rounds: 0 });
      })
      .toThrow("REVIEW_MEASUREMENT");
    expect(account.reserve(scope, owner, "author", { ...quote, rounds: 0 })).toHaveProperty("id");

    const other = { ...scope, taskId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" };
    connection.database
      .prepare(
        `INSERT INTO workflow_run_spend
        (run_id, token_budget, tokens_in, tokens_out, updated_at) VALUES (?, 100, -3, 20, 1)`,
      )
      .run(scope.runId);
    expect
      .soft(() => {
        account.initialize(other, owner, configuration, empty);
      })
      .toThrow("REVIEW_STATE");
  });

  it("mantém a conta por tarefa em nova rodada e grava apenas campos do orçamento", () => {
    const { account, owner, open } = setup();
    const limits = { ...configuration, maxCalls: 1 };
    account.initialize(scope, owner, limits, empty);
    const first = id(account.reserve(scope, owner, "reviewer", quote));
    expect(account.send(scope, owner, first)).toBeNull();
    account.settle(scope, owner, first, completed);
    const reopened = open();
    // A identidade de candidata e prova pertence à rodada. A tarefa continua a mesma.
    reopened.account.initialize(scope, owner, limits, empty);
    expect(reopened.account.reserve(scope, owner, "reviewer", quote)).toEqual({ denial: "budget" });
    expect(() => {
      reopened.account.initialize(scope, owner, configuration, empty);
    }).toThrow("REVIEW_LIMITS");
    const second: ReviewScope = { ...scope, taskId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" };
    expect(reopened.account.snapshot(second)).toBeNull();
    reopened.account.initialize(second, owner, limits, empty);
    expect(reopened.account.reserve(second, owner, "reviewer", quote)).toHaveProperty("id");
    expect(() => {
      reopened.account.initialize({ ...scope, taskId: "/tmp/private-name" }, owner, limits, empty);
    }).toThrow("REVIEW_SCOPE");

    const { database } = reopened.connection;
    const query = (table: string) => database.prepare(`SELECT * FROM ${table}`).all();
    expect(Object.keys(query("workflow_review_accounts")[0] ?? {})).toEqual([
      "run_id",
      "task_id",
      "deadline_ms",
      "max_calls",
      "max_rounds",
      "max_in_flight",
      "tokens_cap",
      "tokens_mode",
      "cost_cap",
      "cost_mode",
      "author_calls",
      "author_rounds",
      "author_tokens",
      "author_cost",
      "author_unmeasured",
      "author_unpriced",
      "workflow_tokens",
      "workflow_cap",
      "workflow_opening_tokens",
      "shared_opening_tokens",
    ]);
    expect(Object.keys(query("workflow_review_reservations")[0] ?? {})).toEqual([
      "run_id",
      "task_id",
      "id",
      "fence",
      "actor",
      "rounds",
      "quoted_tokens",
      "quoted_cost",
      "sent",
      "send_confirmed",
      "outcome",
      "confirmed",
      "measured_tokens",
      "measured_cost",
      "workflow_accounted_through",
    ]);
    expect(query("workflow_run_spend")).toEqual([]);
  });
});
