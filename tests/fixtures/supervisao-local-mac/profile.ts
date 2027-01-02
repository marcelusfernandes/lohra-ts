import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";

import { runCli } from "../../../src/cli.js";
import { readBoundedFile } from "../../../src/commands/chat-recovery-file.js";
import { ChatEffects } from "../../../src/state/chat-effects.js";
import { openStateForEnvironment, SessionRepository } from "../../../src/state/index.js";

export const sumContract = {
  artifact: "resultado.json",
  args: { items: [{ n: 27 }, { n: 42 }] },
  checks: [
    { op: "count", node: "result", input: "items", field: "total" },
    { op: "sum", node: "result", input: "items", field: "soma", by: "n" },
  ],
};

interface Report {
  readonly task?: string;
  readonly decision?: { readonly status: string; readonly revision?: string };
  readonly attempt?: string;
}

interface LocalFixtureOptions {
  readonly contract?: Record<string, unknown>;
  readonly output?: string;
  readonly opaque?: boolean;
  readonly child?: boolean;
  readonly source?: string;
  readonly noContractOnTurn?: boolean;
  readonly seed?: boolean;
}

export function localFixture({
  contract = sumContract,
  output = '{"total":2,"soma":69}',
  opaque = false,
  child = false,
  source = "cli",
  noContractOnTurn = false,
  seed = true,
}: LocalFixtureOptions = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "lohra-local-supervisor-")));
  const cwd = join(root, "work");
  const environment = { HOME: root, LOHRA_HOME: join(root, "profile") };
  const session = "local-session";
  const pending = "private-pending";
  const file = join(cwd, "resultado.json");
  const contractFile = join(cwd, "contrato.json");
  mkdirSync(cwd);
  if (seed) writeFileSync(file, output);
  writeFileSync(contractFile, JSON.stringify(contract));
  const connection = openStateForEnvironment(environment);
  const { database } = connection;
  const sessions = new SessionRepository(database);
  sessions.createSession({ id: session, cwd, source, model: "fixture" });
  if (child)
    database.prepare("UPDATE sessions SET parent_session_id = 'parent' WHERE id = ?").run(session);
  if (seed) {
    const lease = new ChatEffects(database, session);
    lease.claim();
    if (opaque) lease.reserve(pending, null);
    else {
      lease.reserveWrite(pending, {
        cwd,
        request: "synthetic-private-request",
        contractDigest: noContractOnTurn ? null : readBoundedFile(contractFile).receipt.digest,
        obligations: contract.reread ? ["write_file", "read_file"] : ["write_file"],
      });
      const receipt = readBoundedFile(file).receipt;
      lease.record(
        pending,
        JSON.stringify(contract.reread ? { ...receipt, reread: true } : receipt),
      );
    }
    lease.release(false, pending);
  }
  const verify = ["--verify", "contrato.json"];

  async function cli(...args: string[]) {
    let stdout = "";
    let stderr = "";
    const code = await runCli(["supervise", ...args, "--session", session, "--json"], {
      environment,
      cwd,
      stdout: (line) => (stdout += line),
      stderr: (line) => (stderr += line),
      probeOllama: () => {
        throw new Error("unexpected provider probe");
      },
    });
    return { code, stdout, stderr, report: JSON.parse(stdout) as Report };
  }

  return {
    close() {
      connection.close();
      rmSync(root, { recursive: true, force: true });
    },
    async task() {
      const selected = await cli("status", ...verify);
      expect(selected.code).toBe(0);
      expect(selected.report.task).toMatch(/^[a-f0-9]{64}(?:\.[a-f0-9]{64})?$/u);
      return selected.report.task as string;
    },
    async enable(task: string, restarts = "2", tokens = "10") {
      const result = await cli(
        "enable",
        "--task",
        task,
        "--revision",
        "none",
        "--minutes",
        "1",
        "--restarts",
        restarts,
        "--tokens",
        tokens,
        ...verify,
      );
      expect(result).toMatchObject({ code: 0, report: { decision: { status: "enabled" } } });
      return result.report.decision?.revision as string;
    },
    runArgs(task: string, revision: string, wait = 0) {
      return [
        "run",
        "--task",
        task,
        "--revision",
        revision,
        ...verify,
        "--confirm-local-result",
        "--wait-ms",
        String(wait),
      ];
    },
    run(task: string, revision: string, { consent = true, wait = 0 } = {}) {
      const args = this.runArgs(task, revision, wait);
      return cli(...args.filter((value) => consent || value !== "--confirm-local-result"));
    },
    cli,
    file,
    contractFile,
    cwd,
    environment,
    database,
    session,
    root,
    pending() {
      return (
        database
          .prepare("SELECT 1 FROM chat_effects WHERE session_id = ? AND pending IS NOT NULL")
          .get(session) !== undefined
      );
    },
    attempts() {
      return database
        .prepare(
          `SELECT id, quoted_tokens, started, outcome, accepted, usage_json, tokens, usage_complete,
           cost_usd, price_complete FROM chat_supervision_attempts WHERE session_id = ? ORDER BY rowid`,
        )
        .all(session);
    },
    usage: () => sessions.usage(session),
  };
}
