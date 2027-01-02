import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ChatEffects } from "../src/state/chat-effects.js";
import {
  readChatSupervisionBudget,
  reserveChatSupervisionAttempt,
  type ChatSupervisionAttempt,
} from "../src/state/chat-supervision-budget.js";
import { SessionRepository, recordChatSupervisionDecision } from "../src/state/index.js";
import {
  defaultLimits,
  seed,
  session,
  startTime,
  task,
} from "./fixtures/orcamento-supervisao/profile.js";

let scratch: string;
let setup: ReturnType<typeof seed> | undefined;
let attempt: ChatSupervisionAttempt | undefined;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "lohra-supervision-budget-"));
  vi.spyOn(Date, "now").mockReturnValue(startTime);
});

afterEach(() => {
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
    reserve(revision: string, maxTokens = 10) {
      attempt = reserveChatSupervisionAttempt(created.environment, created.budgetTarget, {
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
