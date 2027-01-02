import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ChatEffects } from "../src/state/chat-effects.js";
import {
  readChatSupervisionBudget,
  reserveChatSupervisionAttempt,
  type ChatSupervisionAttempt,
} from "../src/state/chat-supervision-budget.js";
import { SessionRepository, recordChatSupervisionDecision } from "../src/state/index.js";
import { confirmationCases } from "./fixtures/orcamento-supervisao/confirmation.js";
import type { Command } from "./fixtures/orcamento-supervisao/child.js";
import {
  defaultLimits,
  seed,
  seedPending,
  secret,
  session,
  startTime,
  task,
} from "./fixtures/orcamento-supervisao/profile.js";

let scratch: string;
let setup: ReturnType<typeof seed> | undefined;
let attempt: ChatSupervisionAttempt | undefined;
const children = new Set<ChildProcess>();

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "lohra-supervision-budget-"));
  vi.spyOn(Date, "now").mockReturnValue(startTime);
});

afterEach(async () => {
  await Promise.all(
    [...children].map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const ended = once(child, "exit");
      child.kill("SIGKILL");
      await ended;
    }),
  );
  children.clear();
  try {
    attempt?.close();
  } finally {
    attempt = undefined;
    setup?.connection.close();
    setup = undefined;
    rmSync(scratch, { recursive: true, force: true });
    vi.restoreAllMocks();
  }
});

function fixture(proof = true) {
  const created = (setup = seed(scratch, proof));
  return {
    ...created,
    enable(limits = defaultLimits, expectedRevision: string | null = null) {
      const result = recordChatSupervisionDecision(created.environment, created.target, {
        action: "enable",
        expectedRevision,
        limits,
      });
      if (result.status !== "enabled") throw new Error("fixture requires consent");
      return result.revision;
    },
    read() {
      return readChatSupervisionBudget(created.environment, created.budgetTarget);
    },
    reserve(revision: string, maxTokens = 10, target = created.budgetTarget) {
      attempt = reserveChatSupervisionAttempt(created.environment, target, {
        expectedRevision: revision,
        maxTokens,
      });
      return attempt;
    },
  };
}

const measured = {
  apiCalls: 1,
  measuredCalls: 1,
  inputTokens: 3,
  outputTokens: 2,
  cacheReadTokens: 1,
};

it("distingue consulta, posse manual e reserva automática", () => {
  const test = fixture();
  expect(test.read()).toMatchObject({
    decision: { status: "absent" },
    restartsUsed: 0,
    knownTokens: 0,
    openAttempts: 0,
  });
  expect(() => test.reserve("00000000-0000-0000-0000-000000000000")).toThrow(
    "CHAT_SUPERVISION_DECISION",
  );
  const revision = test.enable();
  const manual = new ChatEffects(test.database, session);
  manual.claim();
  try {
    expect(() => test.reserve(revision)).toThrow("CHAT_SESSION_BUSY");
    expect(test.read().restartsUsed).toBe(0);
  } finally {
    manual.release(false, task);
  }
  const reserved = test.reserve(revision);
  expect(() => manual.claim()).toThrow("CHAT_SESSION_BUSY");
  reserved.start();
  expect(() => reserved.start()).toThrow("CHAT_SUPERVISION_ATTEMPT");
  const onAccept = vi.fn(() => undefined);
  expect(reserved.settle({ outcome: "completed", usage: measured }, onAccept)).toEqual({
    accepted: true,
    recordedUsage: true,
  });
  expect(reserved.settle({ outcome: "completed", usage: measured }, onAccept)).toEqual({
    accepted: false,
    recordedUsage: false,
    reason: "already_settled",
  });
  expect(onAccept).toHaveBeenCalledTimes(1);
  expect(
    test.database.prepare("SELECT accepted FROM chat_supervision_attempts").pluck().get(),
  ).toBe(1n);
  expect(test.read()).toMatchObject({
    restartsUsed: 1,
    knownTokens: 6,
    unknownUsage: 0,
    unknownPrice: 1,
  });
  expect(new SessionRepository(test.database).usage(session)).toMatchObject({
    inputTokens: 3,
    outputTokens: 2,
    cacheReadTokens: 1,
    apiCallCount: 1,
    actualCostUsd: null,
  });
  reserved.close();
  expect(manual.claim().pending).toBe(task);
  manual.release(false, task);
});

it("conserva a despesa tardia após retirada de consentimento, sem confirmar a entrega", () => {
  const test = fixture();
  const revision = test.enable();
  const reserved = test.reserve(revision);
  reserved.start();
  expect(
    recordChatSupervisionDecision(test.environment, test.target, {
      action: "cancel",
      expectedRevision: revision,
    }),
  ).toMatchObject({ status: "cancelled" });
  expect(() => {
    reserved.revalidate();
  }).toThrow("CHAT_SUPERVISION_DECISION");
  const onAccept = vi.fn(() => undefined);
  expect(reserved.settle({ outcome: "completed", usage: measured }, onAccept)).toEqual({
    accepted: false,
    recordedUsage: true,
    reason: "decision",
  });
  expect(onAccept).not.toHaveBeenCalled();
  expect(test.read()).toMatchObject({
    decision: { status: "cancelled" },
    restartsUsed: 1,
    knownTokens: 6,
    openAttempts: 0,
  });
});

it("reserva o saldo restante na fronteira e mantém a dívida ao revisar a decisão", () => {
  const test = fixture();
  const revision = test.enable();
  const first = test.reserve(revision);
  first.start();
  expect(first.settle({ outcome: "failed", usage: measured }).recordedUsage).toBe(true);
  first.close();
  const next = test.enable(defaultLimits, revision);
  expect(() => test.reserve(next, 5)).toThrow("CHAT_SUPERVISION_BUDGET");
  const second = test.reserve(next, 4);
  second.start();
  expect(
    second.settle({
      outcome: "completed",
      usage: { ...measured, inputTokens: 1, realUsd: 0.01 },
    }).accepted,
  ).toBe(true);
  second.close();
  expect(test.read()).toMatchObject({
    restartsUsed: 2,
    knownTokens: 10,
    knownCostUsd: 0.01,
    unknownPrice: 1,
  });
  expect(() => test.reserve(next, 1)).toThrow("CHAT_SUPERVISION_BUDGET");
});

it.each(["pause", "revoke"] as const)(
  "recusa início após %s sem medição ou débito fictício",
  (action) => {
    const test = fixture();
    const revision = test.enable();
    const reserved = test.reserve(revision);
    expect(
      recordChatSupervisionDecision(test.environment, test.target, {
        action,
        expectedRevision: revision,
      }),
    ).toMatchObject({ status: action === "pause" ? "paused" : "revoked" });
    expect(() => reserved.start()).toThrow("CHAT_SUPERVISION_DECISION");
    expect(reserved.settle({ outcome: "cancelled" })).toEqual({
      accepted: false,
      recordedUsage: false,
      reason: "not_started",
    });
    expect(test.read()).toMatchObject({ restartsUsed: 1, unknownUsage: 0, knownTokens: 0 });
    expect(new SessionRepository(test.database).usage(session)?.apiCallCount).toBe(0);
  },
);

it("recusa contexto ou comprovante incoerente e mantém a cobrança se a prova muda após a partida", () => {
  const test = fixture();
  const revision = test.enable();
  const quote = { expectedRevision: revision, maxTokens: 10 };
  const wrongContract = {
    ...test.budgetTarget,
    observe: () => ({ contractDigest: "d".repeat(64) }),
  };
  expect(() => reserveChatSupervisionAttempt(test.environment, wrongContract, quote)).toThrow(
    "CHAT_SUPERVISION_DECISION",
  );
  expect(test.read().restartsUsed).toBe(0);

  const authorized = test.reserve(revision);
  authorized.start();
  writeFileSync(test.file, "alteração posterior");
  expect(() => {
    authorized.revalidate();
  }).toThrow("CHAT_SUPERVISION_DECISION");
  expect(authorized.settle({ outcome: "completed", usage: measured })).toEqual({
    accepted: false,
    recordedUsage: true,
    reason: "decision",
  });
  expect(test.read()).toMatchObject({
    restartsUsed: 1,
    knownTokens: 6,
    decision: { status: "blocked", reason: "evidence" },
  });
});

it("não atribui a decisão à outra tarefa da mesma sessão", () => {
  const test = fixture();
  const revision = test.enable();
  new ChatEffects(test.database, session).acknowledge(task);
  const anotherTask = "pending-b";
  seedPending(test.database, test.cwd, test.file, anotherTask);
  expect(() =>
    reserveChatSupervisionAttempt(
      test.environment,
      { ...test.budgetTarget, taskId: anotherTask },
      { expectedRevision: revision, maxTokens: 1 },
    ),
  ).toThrow("CHAT_SUPERVISION_DECISION");
  expect(test.read()).toMatchObject({ restartsUsed: 0, decision: { status: "blocked" } });
});

it("conserva o prazo na partida e na baixa, com o milissegundo anterior permitido", () => {
  const test = fixture();
  const revision = test.enable();
  const reserved = test.reserve(revision);
  vi.mocked(Date.now).mockReturnValue(defaultLimits.deadlineMs - 1);
  reserved.start();
  reserved.revalidate();
  vi.mocked(Date.now).mockReturnValue(defaultLimits.deadlineMs);
  expect(() => {
    reserved.revalidate();
  }).toThrow("CHAT_SUPERVISION_DECISION");
  expect(reserved.settle({ outcome: "completed", usage: measured })).toEqual({
    accepted: false,
    recordedUsage: true,
    reason: "decision",
  });
  expect(test.read()).toMatchObject({
    decision: { status: "blocked", reason: "expired" },
    knownTokens: 6,
  });
});

it("mantém desconhecida a parte sem medição e impede nova partida", () => {
  const test = fixture();
  const revision = test.enable();
  const reserved = test.reserve(revision);
  reserved.start();
  expect(
    reserved.settle({
      outcome: "completed",
      usage: { ...measured, apiCalls: 2 },
    }),
  ).toEqual({ accepted: false, recordedUsage: true, reason: "usage" });
  reserved.close();
  expect(test.read()).toMatchObject({
    restartsUsed: 1,
    knownTokens: 6,
    knownCostUsd: null,
    unknownUsage: 1,
    unknownPrice: 1,
  });
  expect(() => test.reserve(revision, 1)).toThrow("CHAT_SUPERVISION_BUDGET");
});

it("cobra medição tardia de baixa sem registro anterior e nunca a transforma em aceite", () => {
  const test = fixture();
  const revision = test.enable();
  const reserved = test.reserve(revision);
  reserved.start();
  expect(reserved.settle({ outcome: "cancelled" })).toMatchObject({
    accepted: false,
    recordedUsage: false,
    reason: "not_completed",
  });
  expect(test.read()).toMatchObject({ restartsUsed: 1, knownTokens: 0, unknownUsage: 1 });
  const settled = reserved.settle({ outcome: "completed", usage: measured });
  expect(settled).toEqual({ accepted: false, recordedUsage: true, reason: "already_settled" });
  expect(reserved.settle({ outcome: "completed", usage: measured }).recordedUsage).toBe(false);
  expect(test.read()).toMatchObject({ restartsUsed: 1, knownTokens: 6, unknownUsage: 0 });
});

it("recusa a entrega acima da reserva e conserva o consumo que excedeu o teto", () => {
  const test = fixture();
  const revision = test.enable();
  const reserved = test.reserve(revision, 4);
  reserved.start();
  expect(reserved.settle({ outcome: "completed", usage: { ...measured, inputTokens: 8 } })).toEqual(
    { accepted: false, recordedUsage: true, reason: "over_budget" },
  );
  reserved.close();
  expect(test.read().knownTokens).toBe(11);
  expect(() => test.reserve(revision, 1)).toThrow("CHAT_SUPERVISION_BUDGET");
});

it("desfaz só o histórico recusado e conserva a medição comprovada", () => {
  const test = fixture();
  const reserved = test.reserve(test.enable());
  const resources = reserved.start();
  const callback = vi.fn((start: typeof resources) => {
    expect(start.connection.database).toBe(resources.connection.database);
    expect(start.lease).toBe(resources.lease);
    new SessionRepository(start.database).addUsage(session, measured);
    return undefined;
  });
  expect(reserved.settle({ outcome: "completed", usage: measured }, callback)).toEqual({
    accepted: false,
    recordedUsage: true,
    reason: "history",
  });
  expect(callback).toHaveBeenCalledTimes(1);
  expect(new SessionRepository(test.database).usage(session)).toMatchObject({
    inputTokens: 3,
    outputTokens: 2,
    apiCallCount: 1,
  });
  expect(test.read()).toMatchObject({ restartsUsed: 1, knownTokens: 6, unknownUsage: 0 });
});

it("mantém tempo e redução do consentimento fora da decisão de cobrança", () => {
  const test = fixture();
  const reserved = test.reserve(test.enable());
  const resources = reserved.start();
  const callback = vi.fn(() => {
    // A simulated local persistence callback enters before cutoff but
    // returns at the deadline. Its data and the usage use separate savepoints.
    resources.database.exec("CREATE TEMP TABLE synthetic_history(result TEXT)");
    vi.mocked(Date.now).mockReturnValue(defaultLimits.deadlineMs);
    return undefined;
  });
  expect(reserved.settle({ outcome: "completed", usage: measured }, callback)).toEqual({
    accepted: false,
    recordedUsage: true,
    reason: "decision",
  });
  expect(callback).toHaveBeenCalledTimes(1);
  expect(
    resources.database
      .prepare("SELECT 1 FROM temp.sqlite_master WHERE name = 'synthetic_history'")
      .get(),
  ).toBeUndefined();
  expect(test.read()).toMatchObject({ knownTokens: 6, unknownUsage: 0 });
});

it("não devolve saldo nem sobrescreve outra posse ao perder o fence", () => {
  const test = fixture();
  const revision = test.enable();
  const reserved = test.reserve(revision);
  reserved.start();
  test.database
    .prepare("UPDATE chat_effects SET holder = ?, pid = NULL WHERE session_id = ?")
    .run(null, session);
  const other = new ChatEffects(test.database, session);
  other.claim();
  try {
    expect(() => {
      reserved.revalidate();
    }).toThrow("CHAT_EFFECT_FENCE_LOST");
    expect(() => reserved.settle({ outcome: "completed", usage: measured })).toThrow(
      "CHAT_EFFECT_FENCE_LOST",
    );
    expect(() => {
      reserved.close();
    }).toThrow("CHAT_EFFECT_FENCE_LOST");
    expect(test.read()).toMatchObject({ restartsUsed: 1, knownTokens: 0, unknownUsage: 1 });
  } finally {
    other.release(false, task);
  }
  expect(() => test.reserve(revision, 1)).toThrow("CHAT_SUPERVISION_BUDGET");
});

it("não divulga a falha de gravação nem cobra novamente ao repetir a baixa", () => {
  const test = fixture();
  const reserved = test.reserve(test.enable());
  reserved.start();
  test.database.exec(`CREATE TRIGGER fail_usage BEFORE UPDATE OF input_tokens ON sessions
    BEGIN SELECT RAISE(ABORT, '${secret}'); END`);
  try {
    expect(() => reserved.settle({ outcome: "completed", usage: measured })).toThrow(
      /^CHAT_SUPERVISION_STATE$/u,
    );
    expect(test.read()).toMatchObject({ restartsUsed: 1, knownTokens: 0, openAttempts: 1 });
  } finally {
    test.database.exec("DROP TRIGGER fail_usage");
  }
  expect(reserved.settle({ outcome: "completed", usage: measured }).accepted).toBe(true);
  expect(reserved.settle({ outcome: "completed", usage: measured }).recordedUsage).toBe(false);
  expect(test.read()).toMatchObject({ knownTokens: 6, openAttempts: 0 });
});

it("recusa no instante do prazo ainda antes da partida", () => {
  const test = fixture();
  const reserved = test.reserve(test.enable());
  vi.mocked(Date.now).mockReturnValue(defaultLimits.deadlineMs);
  expect(() => reserved.start()).toThrow("CHAT_SUPERVISION_DECISION");
  expect(reserved.settle({ outcome: "cancelled" })).toMatchObject({
    accepted: false,
    recordedUsage: false,
    reason: "not_started",
  });
  expect(test.read()).toMatchObject({ restartsUsed: 1, unknownUsage: 0, knownTokens: 0 });
});

it("conserva o consumo comprovado quando não consegue mais ler a decisão", () => {
  const test = fixture();
  const reserved = test.reserve(test.enable());
  reserved.start();
  test.database.exec("DROP TABLE chat_supervision_decisions");
  expect(() => {
    reserved.revalidate();
  }).toThrow("CHAT_SUPERVISION_STATE");
  const callback = vi.fn(() => undefined);
  expect(reserved.settle({ outcome: "completed", usage: measured }, callback)).toEqual({
    accepted: false,
    recordedUsage: true,
    reason: "unavailable",
  });
  expect(callback).not.toHaveBeenCalled();
  expect(test.read()).toMatchObject({
    restartsUsed: 1,
    knownTokens: 6,
    decision: { status: "absent" },
  });
  expect(
    test.database.prepare("SELECT accepted FROM chat_supervision_attempts").pluck().get(),
  ).toBe(0n);
});

it("conserva o consumo após uma falha explícita no callback e não tenta gravar o histórico outra vez", () => {
  const test = fixture();
  const reserved = test.reserve(test.enable());
  reserved.start();
  const callback = vi.fn(() => {
    throw new Error(secret);
  });
  expect(reserved.settle({ outcome: "completed", usage: measured }, callback)).toEqual({
    accepted: false,
    recordedUsage: true,
    reason: "history",
  });
  expect(reserved.settle({ outcome: "completed", usage: measured }, callback)).toEqual({
    accepted: false,
    recordedUsage: false,
    reason: "already_settled",
  });
  expect(callback).toHaveBeenCalledTimes(1);
  expect(test.read()).toMatchObject({ knownTokens: 6, unknownUsage: 0, openAttempts: 0 });
  expect(
    test.database.prepare("SELECT accepted FROM chat_supervision_attempts").pluck().get(),
  ).toBe(0n);
});

interface Reply {
  readonly value?: unknown;
  readonly error?: string;
}

async function childProcess() {
  const child = fork(
    fileURLToPath(new URL("./fixtures/orcamento-supervisao/child.ts", import.meta.url)),
    [scratch],
    {
      execArgv: ["--import", "tsx"],
      env: { HOME: scratch, LOHRA_HOME: join(scratch, "profile") },
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    },
  );
  children.add(child);
  function reply(stage: string): Promise<Reply> {
    return new Promise((resolve, reject) => {
      function cleanup() {
        clearTimeout(timer);
        child.off("message", received);
        child.off("exit", ended);
      }
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`no IPC response from ${String(child.pid)} for ${stage}`));
      }, 8000);
      function received(message: Reply) {
        cleanup();
        resolve(message);
      }
      function ended(code: number | null, signal: string | null) {
        cleanup();
        reject(new Error(`fixture exited for ${stage}: ${String(code)} ${String(signal)}`));
      }
      child.once("message", received);
      child.once("exit", ended);
    });
  }
  expect(await reply("ready")).toEqual({ value: "ready" });
  return {
    dispatch(command: Command) {
      child.send(command);
    },
    async send(command: Command): Promise<Reply> {
      const pending = reply(command.action);
      child.send(command);
      return pending;
    },
    async kill(): Promise<void> {
      const exited = once(child, "exit");
      expect(child.kill("SIGKILL")).toBe(true);
      await exited;
    },
  };
}

it(
  "permite uma única reserva entre dois processos e guarda a barreira após queda antes da partida",
  { timeout: 15_000 },
  async () => {
    const test = fixture();
    const revision = test.enable();
    const [left, right] = await Promise.all([childProcess(), childProcess()]);
    const command = { action: "reserve", revision, quote: 10 } as const;
    const replies = await Promise.all([left.send(command), right.send(command)]);
    const won = replies.findIndex((reply) => reply.value !== undefined);
    expect(replies.filter((reply) => reply.value !== undefined)).toHaveLength(1);
    expect(replies[1 - won]?.error).toMatch(/^(CHAT_SESSION_BUSY|CHAT_SUPERVISION_STATE)$/u);
    const winner = won === 0 ? left : right;
    const other = won === 0 ? right : left;
    expect(await other.send(command)).toEqual({ error: "CHAT_SESSION_BUSY" });
    await winner.kill();
    expect(await other.send(command)).toEqual({ error: "CHAT_SUPERVISION_BUDGET" });
    await other.kill();
    const fresh = await childProcess();
    expect(await fresh.send({ action: "read" })).toMatchObject({
      value: {
        pending: task,
        budget: { restartsUsed: 1, knownTokens: 0, openAttempts: 1, unknownUsage: 1 },
        totals: { inputTokens: 0, outputTokens: 0, apiCallCount: 0 },
      },
    });
  },
);

it(
  "revalida em processo distinto após pausa e grava o consumo tardio uma vez",
  { timeout: 15_000 },
  async () => {
    const test = fixture();
    const revision = test.enable();
    const [runner, operator] = await Promise.all([childProcess(), childProcess()]);
    const reply = await runner.send({ action: "reserve", revision, quote: 10 });
    expect(typeof (reply.value as { id?: unknown } | undefined)?.id).toBe("string");
    expect(await runner.send({ action: "start" })).toMatchObject({ value: { maxTokens: 10 } });
    expect(await operator.send({ action: "pause", revision })).toMatchObject({
      value: { status: "paused" },
    });
    expect(await runner.send({ action: "revalidate" })).toEqual({
      error: "CHAT_SUPERVISION_DECISION",
    });
    expect(
      await runner.send({ action: "settle", result: { outcome: "completed", usage: measured } }),
    ).toEqual({ value: { accepted: false, recordedUsage: true, reason: "decision" } });
    expect(
      await runner.send({ action: "settle", result: { outcome: "completed", usage: measured } }),
    ).toEqual({ value: { accepted: false, recordedUsage: false, reason: "already_settled" } });
    expect(await runner.send({ action: "close" })).toEqual({ value: "closed" });
    await runner.kill();
    expect(await operator.send({ action: "read" })).toMatchObject({
      value: {
        pending: task,
        budget: { restartsUsed: 1, knownTokens: 6, unknownUsage: 0, openAttempts: 0 },
        totals: { inputTokens: 3, outputTokens: 2, apiCallCount: 1 },
      },
    });
  },
);

it(
  "mata o escritor entre resultado e commit e relê a pendência em outro processo",
  { timeout: 15_000 },
  async () => {
    const test = fixture();
    const revision = test.enable();
    const runner = await childProcess();
    const reply = await runner.send({ action: "reserve", revision, quote: 10 });
    expect(typeof (reply.value as { id?: unknown } | undefined)?.id).toBe("string");
    expect(await runner.send({ action: "start" })).toMatchObject({ value: { maxTokens: 10 } });
    runner.dispatch({
      action: "hold-settle",
      result: { outcome: "completed", usage: measured },
    });
    await vi.waitFor(
      () => {
        expect(existsSync(join(scratch, "inside-settlement"))).toBe(true);
      },
      {
        timeout: 8000,
      },
    );
    await runner.kill();
    const fresh = await childProcess();
    expect(await fresh.send({ action: "read" })).toMatchObject({
      value: {
        pending: task,
        budget: { restartsUsed: 1, knownTokens: 0, openAttempts: 1, unknownUsage: 1 },
        totals: { inputTokens: 0, outputTokens: 0, apiCallCount: 0 },
      },
    });
    expect(await fresh.send({ action: "reserve", revision, quote: 10 })).toEqual({
      error: "CHAT_SUPERVISION_BUDGET",
    });
    expect(await fresh.send({ action: "clock", now: defaultLimits.deadlineMs + 1 })).toEqual({
      value: "advanced",
    });
    expect(await fresh.send({ action: "read" })).toMatchObject({
      value: {
        pending: task,
        budget: { restartsUsed: 1, knownTokens: 0, openAttempts: 1, unknownUsage: 1 },
      },
    });
  },
);

confirmationCases(fixture, measured);
