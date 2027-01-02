import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";

import { runCli } from "../src/cli.js";
import { ChatEffects } from "../src/state/chat-effects.js";
import { readBoundedFile } from "../src/commands/chat-recovery-file.js";
import { localFixture, sumContract } from "./fixtures/supervisao-local-mac/profile.js";
import {
  localProvider,
  openReader,
  phaseTime,
  startCli,
  startSupervisor,
  waiting,
} from "./fixtures/supervisao-local-mac/process.js";

let fixture: ReturnType<typeof localFixture> | undefined;

const processes: ReturnType<typeof startCli>[] = [];

function track<T extends ReturnType<typeof startCli>>(process: T): T {
  processes.push(process);
  return process;
}

afterEach(async () => {
  await Promise.all(
    processes.splice(0).map(async ({ child, done }) => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await done;
    }),
  );
  vi.restoreAllMocks();
  fixture?.close();
  fixture = undefined;
});

it.each([[["--help"]], [["run", "--help"]]])(
  "descreve as opções do supervisor em %j",
  async (args) => {
    let help = "";
    const code = await runCli(["supervise", ...args], {
      environment: {},
      stdout: (line) => {
        help += line;
      },
      stderr: () => undefined,
    });
    expect(code).toBe(0);
    expect(help).toContain("--confirm-local-result");
    expect(help).toContain("--wait-ms");
  },
);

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
  const later = await test.cli("status", "--task", task);
  expect(later).toMatchObject({
    code: 0,
    report: {
      availability: "absent",
      local_result: { outcome: "local_result_confirmed", attempt: result.report.attempt },
    },
  });
  expect(readBoundedFile(test.file)).toEqual(original);
  expect((await test.run(task, revision)).code).toBe(1);
  expect(test.attempts()).toHaveLength(1);

  const lease = new ChatEffects(test.database, test.session);
  expect(lease.claim().pending).toBeNull();
  lease.release(false, null);
});

it("aceita um resultado de contagem integral sem exigir soma", async () => {
  const test = (fixture = localFixture({
    contract: { ...sumContract, checks: sumContract.checks.slice(0, 1) },
    output: '{"total":2}',
  }));
  const task = await test.task();
  const revision = await test.enable(task);
  expect((await test.run(task, revision)).code).toBe(0);
  expect(test.pending()).toBe(false);
});

it.each([
  ["cálculo divergente", { output: '{"total":2,"soma":70}' }, "LOCAL_RESULT"],
  ["campo sem prova", { output: '{"total":2,"soma":69,"comentario":"livre"}' }, "LOCAL_RESULT"],
  ["tipo divergente", { output: '{"total":2,"soma":"69"}' }, "LOCAL_RESULT"],
  ["campo obrigatório ausente", { output: '{"total":2}' }, "LOCAL_RESULT"],
  ["releitura", { contract: { ...sumContract, reread: true } }, "LOCAL_CONTRACT"],
  [
    "digest",
    { contract: { artifact: "resultado.json", sha256: "0".repeat(64) } },
    "LOCAL_CONTRACT",
  ],
] as const)("recusa %s e conserva a pendência", async (_label, options, error) => {
  const test = (fixture = localFixture(options));
  const task = await test.task();
  const revision = await test.enable(task);
  expect(await test.run(task, revision)).toMatchObject({
    code: 1,
    report: { outcome: "local_result_pending", error: "CHAT_SUPERVISION_" + error, api_calls: 0 },
  });
  expect(test.attempts()).toEqual([]);
  expect(test.pending()).toBe(true);
});

it.each([
  ["efeito opaco", { opaque: true }],
  ["filho", { child: true }],
  ["entrada fora do chat local", { source: "cron" }],
  ["sem contrato prévio", { noContractOnTurn: true }],
] as const)("recusa habilitação e execução de %s", async (_label, options) => {
  const test = (fixture = localFixture(options));
  const task = await test.task();
  const decision = await test.cli(
    "enable",
    "--task",
    task,
    "--revision",
    "none",
    "--minutes",
    "1",
    "--restarts",
    "2",
    "--tokens",
    "10",
    "--verify",
    "contrato.json",
  );
  expect(decision.code).toBe(1);
  expect((await test.run(task, "none")).report).toMatchObject({
    error: "CHAT_SUPERVISION_DECISION",
    api_calls: 0,
  });
  expect(test.pending()).toBe(true);
  expect(test.attempts()).toEqual([]);
});

it.each([
  ["artefato", "file"],
  ["contrato", "contractFile"],
] as const)(
  "recusa %s regravado durante a espera mesmo com os mesmos bytes",
  async (_label, field) => {
    const test = (fixture = localFixture());
    const task = await test.task();
    const revision = await test.enable(task);
    const run = test.run(task, revision, { wait: 150 });
    await vi.waitFor(
      () => {
        expect(test.attempts()).toHaveLength(1);
      },
      { interval: 5 },
    );
    writeFileSync(test[field], readFileSync(test[field]));
    expect(await run).toMatchObject({ code: 1, report: { api_calls: 0 } });
    expect(test.pending()).toBe(true);
    expect(test.attempts()).toMatchObject([{ started: 0n, accepted: 0n, outcome: "failed" }]);
  },
);

it.each(["pause", "cancel", "revoke"] as const)(
  "impede a conclusão se %s ocorre durante a espera de outro processo",
  async (action) => {
    const test = (fixture = localFixture());
    const task = await test.task();
    const revision = await test.enable(task);
    const process = track(
      startSupervisor(test, test.runArgs(task, revision, 1_500), { holdAt: "idle_wait" }),
    );
    await waiting(test, process);
    const withdrawal = await test.cli(action, "--task", task, "--revision", revision);
    expect(withdrawal.code).toBe(0);
    expect(process.child.kill("SIGCONT")).toBe(true);
    const result = await process.done;
    expect(result).toMatchObject({ code: 1, signal: null });
    expect(JSON.parse(result.stdout)).toMatchObject({
      outcome: "local_result_pending",
      error: "CHAT_SUPERVISION_DECISION",
      api_calls: 0,
    });
    expect(test.pending()).toBe(true);
    expect(test.attempts()).toMatchObject([{ started: 0n, accepted: 0n, outcome: "failed" }]);
  },
);

it("mantém a posse com processo suspenso e só uma tentativa conclui após retorno", async () => {
  const test = (fixture = localFixture());
  const task = await test.task();
  const revision = await test.enable(task);
  const first = track(
    startSupervisor(test, test.runArgs(task, revision, 2_500), { holdAt: "idle_wait" }),
  );
  await waiting(test, first);
  const second = track(startSupervisor(test, test.runArgs(task, revision)));
  const refused = await second.done;
  expect(refused).toMatchObject({ code: 1, signal: null });
  expect(JSON.parse(refused.stdout)).toMatchObject({ error: "CHAT_SESSION_BUSY", api_calls: 0 });
  expect(test.attempts()).toHaveLength(1);
  expect(first.child.kill("SIGCONT")).toBe(true);
  expect(first.child.kill("SIGCONT")).toBe(true);
  expect(await first.done).toMatchObject({ code: 0, signal: null });
  expect(test.attempts()).toMatchObject([{ started: 1n, accepted: 1n }]);
  expect(test.pending()).toBe(false);
}, 15_000);

it("mantém a pendência quando um concorrente encontra o perfil travado dentro da revalidação", async () => {
  const test = (fixture = localFixture());
  const task = await test.task();
  const revision = await test.enable(task);
  const original = readBoundedFile(test.file);
  const usage = test.usage();
  const first = track(
    startSupervisor(test, test.runArgs(task, revision, 2_500), { holdAt: "ready_transaction" }),
  );
  await waiting(test, first, "ready_transaction");

  const second = track(startSupervisor(test, test.runArgs(task, revision)));
  const refused = await second.done;
  expect(refused).toMatchObject({ code: 1, signal: null });
  expect(JSON.parse(refused.stdout)).toMatchObject({
    error: "CHAT_SUPERVISION_STATE",
    outcome: "local_result_pending",
    api_calls: 0,
    tool_calls: [],
  });
  expect(first.child.kill("SIGKILL")).toBe(true);
  expect(await first.done).toMatchObject({ code: null, signal: "SIGKILL" });
  expect(test.attempts()).toHaveLength(1);
  expect(test.attempts()).toMatchObject([{ started: 0n, outcome: null, accepted: null }]);
  expect(test.pending()).toBe(true);
  expect(test.usage()).toEqual(usage);
  expect(readBoundedFile(test.file)).toEqual(original);
}, 15_000);

it.each([
  ["SIGTERM", "cancelled", null],
  ["SIGKILL", null, "SIGKILL"],
] as const)("conserva a pendência após %s enquanto aguarda", async (signal, outcome, endedBy) => {
  const test = (fixture = localFixture());
  const task = await test.task();
  const revision = await test.enable(task);
  const process = track(startSupervisor(test, test.runArgs(task, revision, 4_000)));
  await waiting(test, process);
  expect(process.child.kill(signal)).toBe(true);
  const ended = await process.done;
  expect(ended.signal).toBe(endedBy);
  expect(test.pending()).toBe(true);
  expect(test.attempts()).toMatchObject([{ started: 0n, outcome }]);
  if (outcome === null) {
    expect((await test.run(task, revision)).report).toMatchObject({
      error: "CHAT_SUPERVISION_BUDGET",
      api_calls: 0,
    });
    expect(test.attempts()).toHaveLength(1);
  } else {
    expect(JSON.parse(ended.stdout)).toMatchObject({
      error: "CHAT_SUPERVISION_LOCAL_INTERRUPTED",
      api_calls: 0,
    });
  }
});

it.each([
  { journal: "delete", release: "before" },
  { journal: "delete", release: "after" },
  { journal: "delete", release: "local" },
  { journal: "delete", release: "interrupt" },
  { journal: "wal", release: "while_open" },
] as const)(
  "confere confirmação local com leitor separado em $journal e liberação $release",
  async ({ journal, release }) => {
    const test = (fixture = localFixture());
    expect(test.database.pragma("journal_mode = " + journal, { simple: true })).toBe(journal);
    const task = await test.task();
    const revision = await test.enable(task);
    const deadline = Date.now() + (release === "local" ? 25_000 : 5_000);
    test.database.prepare("UPDATE chat_supervision_decisions SET deadline_ms = ?").run(deadline);
    const file = readBoundedFile(test.file);
    const usage = test.usage();
    const waitMs = 1_200;
    const supervisor = track(
      startSupervisor(test, test.runArgs(task, revision, waitMs), {
        holdAt: "idle_wait",
      }),
    );
    await waiting(test, supervisor);
    const idleAt = await phaseTime(test, supervisor, "idle_wait");
    const releaseReader = await openReader(test);
    try {
      const cutoff = release === "local" ? idleAt + waitMs + 5_400 : deadline + 250;
      if (release === "local") await setTimeout(Math.max(0, idleAt + 3_600 - Date.now()));
      expect(supervisor.child.kill("SIGCONT")).toBe(true);
      await phaseTime(test, supervisor, "completion_entry");

      const success = release === "before" || release === "while_open";
      if (release === "before") await releaseReader();
      if (release === "interrupt") expect(supervisor.child.kill("SIGTERM")).toBe(true);
      let closedBeforeRelease = false;
      if (!success) {
        // A correct supervisor can already exit while the reader is holding
        // the database. The red version returns success after this release.
        const resultBeforeRelease = await Promise.race([
          supervisor.done,
          setTimeout(Math.max(0, cutoff - Date.now()), undefined, { ref: false }),
        ]);
        expect(Date.now()).toBeLessThan(release === "local" ? deadline : deadline + 2_000);
        closedBeforeRelease = resultBeforeRelease !== undefined;
        if (resultBeforeRelease) {
          expect(resultBeforeRelease.code).toBe(1);
          expect(JSON.parse(resultBeforeRelease.stdout)).toMatchObject({
            outcome: "local_result_pending",
            cleanup_error: "CHAT_SUPERVISION_STATE",
            ...(release === "interrupt" ? { error: "CHAT_SUPERVISION_LOCAL_INTERRUPTED" } : {}),
          });
          expect(test.pending()).toBe(true);
          expect(test.attempts()).toMatchObject([{ started: 0n, accepted: null, outcome: null }]);
        }
        await releaseReader();
      }

      const ended = await supervisor.done;
      expect(ended, ended.stdout + ended.stderr).toMatchObject({
        code: success ? 0 : 1,
        signal: null,
      });
      expect(JSON.parse(ended.stdout)).toMatchObject({
        outcome: success ? "local_result_confirmed" : "local_result_pending",
        api_calls: 0,
        tool_calls: [],
      });
      expect(test.attempts()).toHaveLength(1);
      expect(test.attempts()[0]).toMatchObject({ started: success ? 1n : 0n });
      expect(test.pending()).toBe(!success);
      if (success) expect(Date.now()).toBeLessThan(deadline);
      else {
        expect(closedBeforeRelease, ended.stdout + ended.stderr).toBe(true);
        expect(test.attempts()[0]).toMatchObject({ accepted: null, outcome: null });
        const manual = new ChatEffects(test.database, test.session);
        const claimed = manual.claim();
        expect(claimed.pending).not.toBeNull();
        manual.release(false, claimed.pending);
      }
      expect(readBoundedFile(test.file)).toEqual(file);
      expect(test.usage()).toEqual(usage);
    } finally {
      await releaseReader();
    }
  },
  15_000,
);

it("revalida a decisão efetivada enquanto o acesso de confirmação está bloqueado", async () => {
  const test = (fixture = localFixture());
  expect(test.database.pragma("journal_mode = delete", { simple: true })).toBe("delete");
  const task = await test.task();
  const revision = await test.enable(task);
  const supervisor = track(
    startSupervisor(test, test.runArgs(task, revision, 1_200), {
      holdAt: "idle_wait",
    }),
  );
  await waiting(test, supervisor);
  test.database.exec("BEGIN IMMEDIATE");
  try {
    test.database.exec(`
      UPDATE chat_supervision_decisions
      SET status = 'revoked', evidence_id = NULL, deadline_ms = NULL,
          max_restarts = NULL, max_tokens = NULL
    `);
    expect(supervisor.child.kill("SIGCONT")).toBe(true);
    await phaseTime(test, supervisor, "completion_entry");
    test.database.exec("COMMIT");
  } finally {
    if (test.database.inTransaction) test.database.exec("ROLLBACK");
  }

  const ended = await supervisor.done;
  expect(ended, ended.stdout + ended.stderr).toMatchObject({ code: 1, signal: null });
  expect(JSON.parse(ended.stdout)).toMatchObject({
    error: "CHAT_SUPERVISION_DECISION",
    outcome: "local_result_pending",
    api_calls: 0,
    tool_calls: [],
  });
  expect(test.attempts()).toMatchObject([{ started: 0n, outcome: "failed", accepted: 0n }]);
  expect(test.pending()).toBe(true);
}, 12_000);

it("revalida o prazo na volta e quando a espera cruzaria a autorização", async () => {
  const test = (fixture = localFixture());
  const task = await test.task();
  const revision = await test.enable(task);
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const run = test.run(task, revision, { wait: 150 });
  await vi.waitFor(
    () => {
      expect(test.attempts()).toHaveLength(1);
    },
    { interval: 5 },
  );
  now += 60_000;
  expect(await run).toMatchObject({
    code: 1,
    report: { error: "CHAT_SUPERVISION_LOCAL_DEADLINE", api_calls: 0 },
  });
  expect(test.pending()).toBe(true);
  expect(test.attempts()).toMatchObject([{ started: 0n, accepted: 0n }]);
  expect((await test.run(task, revision)).report).toMatchObject({
    error: "CHAT_SUPERVISION_DECISION",
  });
  expect(test.attempts()).toHaveLength(1);
});

it("reverte a confirmação se o perfil não puder dar baixa à pendência", async () => {
  const test = (fixture = localFixture());
  const task = await test.task();
  const revision = await test.enable(task);
  test.database.exec(`
    CREATE TRIGGER broken_release BEFORE DELETE ON chat_effects
    BEGIN SELECT RAISE(IGNORE); END;
  `);
  const usage = test.usage();
  const before = readBoundedFile(test.file);
  const result = await test.run(task, revision);
  expect(result).toMatchObject({
    code: 1,
    report: { api_calls: 0, outcome: "local_result_pending" },
  });
  expect(test.attempts()).toMatchObject([{ started: 0n, outcome: "failed", accepted: 0n }]);
  expect(test.pending()).toBe(true);
  expect(test.usage()).toEqual(usage);
  expect(readBoundedFile(test.file)).toEqual(before);
  expect(result.stdout + result.stderr).not.toMatch(/resultado\.json|private-pending/u);
});

it("conserva a pendência se o banco fica indisponível durante a espera", async () => {
  const test = (fixture = localFixture());
  const task = await test.task();
  const revision = await test.enable(task);
  const result = test.run(task, revision, { wait: 150 });
  await vi.waitFor(
    () => {
      expect(test.attempts()).toHaveLength(1);
    },
    { interval: 5 },
  );
  test.database.exec("DROP TABLE chat_supervision_decisions");
  expect(await result).toMatchObject({
    code: 1,
    report: { error: "CHAT_SUPERVISION_STATE", api_calls: 0 },
  });
  expect(test.pending()).toBe(true);
  expect(test.attempts()).toMatchObject([{ started: 0n, accepted: 0n }]);
});

it("exige saldo para a reserva mínima e preserva a medição anterior", async () => {
  const test = (fixture = localFixture());
  const task = await test.task();
  const revision = await test.enable(task, "2", "1");
  test.database.exec(`
    INSERT INTO chat_supervision_attempts
      (profile_id, session_id, task_id, id, fence, revision, quoted_tokens, started,
       outcome, accepted, usage_json, tokens, usage_complete, cost_usd, price_complete)
    SELECT profile_id, session_id, task_id, '11111111-1111-4111-8111-111111111111',
       '22222222-2222-4222-8222-222222222222', revision, 1, 1, 'failed', 0,
       '{"apiCalls":1}', 1, 1, NULL, 0
      FROM chat_supervision_decisions;
  `);
  const before = test.attempts();
  expect(await test.run(task, revision)).toMatchObject({
    code: 1,
    report: { error: "CHAT_SUPERVISION_BUDGET", api_calls: 0 },
  });
  expect(test.attempts()).toEqual(before);
  expect(test.pending()).toBe(true);
});

it("não pressupõe saldo após reserva anterior e falha se a posse for perdida", async () => {
  const test = (fixture = localFixture());
  const task = await test.task();
  const revision = await test.enable(task, "1");
  const result = test.run(task, revision, { wait: 150 });
  await vi.waitFor(
    () => {
      expect(test.attempts()).toHaveLength(1);
    },
    { interval: 5 },
  );
  test.database.exec("UPDATE chat_effects SET holder = NULL, pid = NULL");
  expect(await result).toMatchObject({
    code: 1,
    report: { error: "CHAT_EFFECT_FENCE_LOST", api_calls: 0 },
  });
  const second = await test.run(task, revision);
  expect(second.report).toMatchObject({ error: "CHAT_SUPERVISION_BUDGET", api_calls: 0 });
  expect(test.pending()).toBe(true);
  expect(test.attempts()).toMatchObject([{ started: 0n, outcome: null }]);
});

it("distingue indisponibilidade antes da escrita e confirma após queda real com um único efeito", async () => {
  const test = (fixture = localFixture({ seed: false }));
  const provider = await localProvider();
  const chatArgs = [
    "chat",
    "--json",
    "--no-input",
    "--provider",
    "ollama",
    "--model",
    "fixture",
    "--session",
    test.session,
    "--verify",
    "contrato.json",
    "Grave em resultado.json a contagem total e a soma dos valores 27 e 42.",
  ];
  const writes = join(test.root, "writes");
  writeFileSync(writes, "");
  try {
    const beforeAnyWrite = track(startCli(test, chatArgs, { provider: provider.url }));
    const missing = await beforeAnyWrite.done;
    expect(missing, missing.stderr).toMatchObject({ code: 1, signal: null });
    const absent = await test.cli("status", "--verify", "contrato.json");
    expect(absent.report).toMatchObject({ availability: "absent", decision: { status: "absent" } });
    expect(readFileSync(writes, "utf-8")).toBe("");
    expect(provider.calls).toHaveLength(1);

    provider.allowWrite(true);
    const interrupted = track(
      startCli(test, chatArgs, { provider: provider.url, afterReceipt: true }),
    );
    const killed = await interrupted.done;
    expect(killed, killed.stdout + killed.stderr).toMatchObject({ code: null, signal: "SIGKILL" });
    expect(test.pending()).toBe(true);
    expect(readFileSync(writes, "utf-8")).toBe("x");
    const original = readBoundedFile(test.file);
    const usage = test.usage();
    const requestCount = provider.calls.length;
    provider.allowWrite(false);

    const task = await test.task();
    const revision = await test.enable(task);
    const supervisor = track(
      startSupervisor(test, test.runArgs(task, revision, 1_000), { provider: provider.url }),
    );
    await waiting(test, supervisor);
    provider.allowWrite(true);
    const result = await supervisor.done;
    expect(result, result.stderr).toMatchObject({ code: 0, signal: null });
    expect(JSON.parse(result.stdout)).toMatchObject({
      outcome: "local_result_confirmed",
      api_calls: 0,
      tool_calls: [],
    });
    expect(provider.calls.length).toBe(requestCount);
    expect(test.pending()).toBe(false);
    expect(test.usage()).toEqual(usage);
    expect(readFileSync(writes, "utf-8")).toBe("x");
    expect(readBoundedFile(test.file)).toEqual(original);
  } finally {
    await provider.close();
  }
}, 18_000);
