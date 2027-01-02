import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runCli } from "../src/cli.js";
import { readBoundedFile } from "../src/commands/chat-recovery-file.js";
import { ChatEffects } from "../src/state/chat-effects.js";
import {
  openStateForEnvironment,
  SessionRepository,
  type StateConnection,
} from "../src/state/index.js";

const session = "session-a";
const secret = "private-submission";
const pending = "private-pending";
let scratch: string;
let cwd: string;
let dbPath: string;
let file: string;
let environment: Record<string, string>;
let connection: StateConnection | undefined;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "lohra-supervise-"));
  cwd = join(scratch, "workspace");
  mkdirSync(cwd);
  dbPath = join(scratch, "profile", "state.db");
  file = join(cwd, "private-delivery");
  environment = { HOME: scratch, LOHRA_HOME: join(scratch, "profile") };
});

afterEach(() => {
  vi.restoreAllMocks();
  connection?.close();
  connection = undefined;
  rmSync(scratch, { recursive: true, force: true });
});

const profile = () => (connection ??= openStateForEnvironment(environment)).database;

function seed({
  task = pending,
  proof = true,
  contractDigest = null,
  id = session,
}: {
  task?: string;
  proof?: boolean;
  contractDigest?: string | null;
  id?: string;
} = {}) {
  const db = profile();
  if (!db.prepare("SELECT id FROM sessions WHERE id = ?").get(id))
    new SessionRepository(db).createSession({ id, cwd });
  const owner = new ChatEffects(db, id);
  owner.claim();
  if (proof) {
    if (!existsSync(file)) writeFileSync(file, "untouched");
    owner.reserveWrite(task, { cwd, request: secret, contractDigest, obligations: ["write_file"] });
    owner.record(task, JSON.stringify(readBoundedFile(file).receipt));
  } else {
    owner.reserve(task, null);
  }
  owner.release(false, task);
}

interface Report {
  readonly availability?: string;
  readonly task?: string;
  readonly decision?: {
    readonly status: string;
    readonly revision?: string;
    readonly limits?: unknown;
  };
  readonly error?: string;
}

async function cli(...args: string[]) {
  let stdout = "";
  let stderr = "";
  const probe = vi.fn(() => Promise.resolve(false));
  const code = await runCli(["supervise", ...args, "--json"], {
    cwd,
    environment,
    stdout: (line) => {
      stdout += line;
    },
    stderr: (line) => {
      stderr += line;
    },
    probeOllama: probe,
  });
  expect(probe).not.toHaveBeenCalled();
  return { code, stdout, stderr, result: JSON.parse(stdout) as Report };
}

const status = (...args: string[]) => cli("status", "--session", session, ...args);
const flags = ["--minutes", "2", "--restarts", "3", "--tokens", "400"];

async function selected(...args: string[]) {
  const report = await status(...args);
  expect(report.code).toBe(0);
  expect(report.result.task).toMatch(/^[a-f0-9]{64}(?:\.[a-f0-9]{64})?$/);
  return report.result.task as string;
}

function decide(action: string, task: string, revision: string, ...args: string[]) {
  return cli(action, "--session", session, "--task", task, "--revision", revision, ...args);
}

function startProcess(args: readonly string[], start?: Promise<unknown>) {
  const entry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const script =
    "process.stdin.once('data', async () => { const {runCli} = await import(process.argv[1]); process.exitCode = await runCli(process.argv.slice(2)); });";
  const child = spawn(
    process.execPath,
    [
      "--import",
      import.meta.resolve("tsx"),
      "--input-type=module",
      "-e",
      script,
      entry,
      "supervise",
      ...args,
      "--json",
    ],
    {
      cwd,
      env: { ...environment, PATH: process.env.PATH ?? "" },
      timeout: 15000,
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (line: string) => {
    stdout += line;
  });
  child.stderr.setEncoding("utf8").on("data", (line: string) => {
    stderr += line;
  });
  const result = new Promise<{ code: number | null; result: Report }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      try {
        resolve({ code, result: JSON.parse(stdout) as Report });
      } catch {
        reject(new Error(stdout + stderr));
      }
    });
  });
  void Promise.resolve(start).then(() => child.stdin.end("start\n"));
  return result;
}

describe("preferências locais de supervisão", () => {
  it("distingue ausência de erro de leitura sem criar ou migrar o perfil", async () => {
    expect(await status()).toMatchObject({ code: 0, result: { availability: "absent" } });
    expect(existsSync(dbPath)).toBe(false);
    mkdirSync(dbPath, { recursive: true });
    expect(await status()).toMatchObject({ code: 1, result: { availability: "read_failed" } });
  });

  it("lê o WAL com decisão ausente, sem alterar estado, arquivo, ou revelar conteúdo", async () => {
    seed();
    const before = [readFileSync(dbPath), readFileSync(dbPath + "-wal")];
    const report = await status();
    expect(report).toMatchObject({
      code: 0,
      result: { availability: "eligible", decision: { status: "absent" } },
    });
    expect([readFileSync(dbPath), readFileSync(dbPath + "-wal")]).toEqual(before);
    expect(readFileSync(file, "utf8")).toBe("untouched");
    for (const value of [scratch, file, secret, pending, "untouched"])
      expect(report.stdout + report.stderr).not.toContain(value);
    expect(profile().prepare("SELECT * FROM chat_supervision_decisions").all()).toEqual([]);
  });

  it("distingue dono ativo, dono inconclusivo e operação opaca", async () => {
    seed({ proof: false });
    expect((await status()).result.availability).toBe("opaque");
    const db = profile();
    const owner = new ChatEffects(db, session);
    owner.claim();
    expect((await status()).result.availability).toBe("active");
    const probe = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("private probe error"), { code: "EPERM" });
    });
    expect((await status()).result.availability).toBe("inconclusive");
    probe.mockRestore();
    owner.release(false, pending);
  });

  it("habilita, pausa, revoga e cancela apenas com revisão e seleção explícitas", async () => {
    seed();
    const task = await selected();
    const enabled = await decide("enable", task, "none", ...flags);
    expect(enabled).toMatchObject({
      code: 0,
      result: {
        decision: {
          status: "enabled",
          limits: { maxRestarts: 3, maxTokens: 400 },
        },
      },
    });
    const enabledRevision = enabled.result.decision?.revision as string;
    expect(await decide("pause", task, enabledRevision)).toMatchObject({
      code: 0,
      result: { decision: { status: "paused" } },
    });
    expect(await decide("enable", task, enabledRevision, ...flags)).toMatchObject({
      code: 1,
      result: { error: "CHAT_SUPERVISION_STALE" },
    });
    const pausedRevision = (await status("--task", task)).result.decision?.revision as string;
    const revoked = await decide("revoke", task, pausedRevision);
    expect(revoked).toMatchObject({ code: 0, result: { decision: { status: "revoked" } } });
    const cancelled = await decide("cancel", task, revoked.result.decision?.revision as string);
    expect(cancelled).toMatchObject({ code: 0, result: { decision: { status: "cancelled" } } });
    expect(
      await decide("enable", task, cancelled.result.decision?.revision as string, ...flags),
    ).toMatchObject({ code: 1, result: { error: "CHAT_SUPERVISION_CANCELLED" } });
  });

  it("recusa consentimento com contrato, permissões ou pendência alterados", async () => {
    const contract = join(cwd, "private-contract.json");
    writeFileSync(
      contract,
      JSON.stringify({ artifact: "private-delivery", sha256: "b".repeat(64) }),
    );
    seed({ contractDigest: readBoundedFile(contract).receipt.digest });
    const source = ["--verify", contract];
    const task = await selected(...source);
    expect((await status()).result.availability).toBe("inconclusive");
    chmodSync(cwd, 0o500);
    expect((await decide("enable", task, "none", ...flags, ...source)).code).toBe(1);
    chmodSync(cwd, 0o700);
    const newTask = await selected(...source);
    writeFileSync(
      contract,
      JSON.stringify({ artifact: "private-delivery", sha256: "c".repeat(64) }),
    );
    expect((await decide("enable", newTask, "none", ...flags, ...source)).code).toBe(1);
    const owner = new ChatEffects(profile(), session);
    owner.claim();
    owner.release(true, pending);
    seed({ task: "other-task" });
    expect((await decide("enable", task, "none", ...flags, ...source)).code).toBe(1);
    expect((await status()).result).toMatchObject({
      availability: "eligible",
      decision: { status: "absent" },
    });
  });

  it("recusa argumento privado sem eco e deixa a confirmação manual fora do comando", async () => {
    seed();
    const { code, stdout, stderr } = await status("--ack-effects", pending);
    expect(code).toBe(2);
    expect(stdout + stderr).not.toContain(pending);
    expect(JSON.parse(stdout)).toEqual({ error: "CHAT_SUPERVISION_INVALID_ARGUMENTS" });
  });

  it("dois processos só confirmam uma revisão e outro processo vê a pausa persistida", async () => {
    seed();
    const task = await selected();
    const enabled = await decide("enable", task, "none", ...flags);
    const selection = ["--session", session, "--task", task];
    const revision = ["--revision", enabled.result.decision?.revision as string];
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = startProcess(["pause", ...selection, ...revision], barrier);
    const second = startProcess(["pause", ...selection, ...revision], barrier);
    release();
    const results = await Promise.all([first, second]);
    expect(results.map(({ code }) => code).sort()).toEqual([0, 1]);
    expect(results.find(({ code }) => code === 1)?.result.error).toBe("CHAT_SUPERVISION_STALE");
    connection?.close();
    connection = undefined;
    expect(await startProcess(["status", ...selection])).toMatchObject({
      code: 0,
      result: { decision: { status: "paused" } },
    });
    expect(readFileSync(file, "utf8")).toBe("untouched");
  }, 30000);
});
