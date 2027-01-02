import { afterEach, expect, it } from "vitest";

import { ChatEffects } from "../src/state/chat-effects.js";
import { readBoundedFile } from "../src/commands/chat-recovery-file.js";
import { localFixture } from "./fixtures/supervisao-local-mac/profile.js";

let fixture: ReturnType<typeof localFixture> | undefined;

afterEach(() => {
  fixture?.close();
  fixture = undefined;
});

it("exige decisão persistida e consentimento para o resultado local", async () => {
  const test = (fixture = localFixture());
  const task = await test.task();
  const result = await test.run(task, "none");
  expect(result).toMatchObject({
    code: 1,
    report: {
      mode: "automatic_local",
      outcome: "local_result_pending",
      error: "CHAT_SUPERVISION_DECISION",
      api_calls: 0,
      tool_calls: [],
    },
  });
  expect(test.attempts()).toEqual([]);
  expect(test.pending()).toBe(true);

  const revision = await test.enable(task);
  expect((await test.run(task, revision, { consent: false })).code).toBe(2);
  expect(test.attempts()).toEqual([]);
  expect(test.pending()).toBe(true);
});

it("confirma o resultado conferido com uma reserva e nenhuma chamada ou escrita nova", async () => {
  const test = (fixture = localFixture());
  const task = await test.task();
  const revision = await test.enable(task);
  const original = readBoundedFile(test.file);
  const usage = test.usage();
  const result = await test.run(task, revision);
  expect(result).toMatchObject({
    code: 0,
    report: {
      mode: "automatic_local",
      outcome: "local_result_confirmed",
      api_calls: 0,
      tool_calls: [],
    },
  });
  expect(result.report.attempt).toMatch(/^[\da-f-]{36}$/u);
  expect(test.attempts()).toEqual([
    {
      id: result.report.attempt,
      quoted_tokens: 1n,
      started: 1n,
      outcome: "completed",
      accepted: 1n,
      usage_json: '{"mode":"local_result","apiCalls":0}',
      tokens: 0n,
      usage_complete: 1n,
      cost_usd: 0,
      price_complete: 1n,
    },
  ]);
  expect(test.usage()).toEqual(usage);
  expect(test.pending()).toBe(false);
  expect(readBoundedFile(test.file)).toEqual(original);
  expect((await test.run(task, revision)).code).toBe(1);
  expect(test.attempts()).toHaveLength(1);

  const lease = new ChatEffects(test.database, test.session);
  expect(lease.claim().pending).toBeNull();
  lease.release(false, null);
});
