import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runCli } from "../src/cli.js";
import { readBoundedFile } from "../src/commands/chat-recovery-file.js";
import { ChatEffects } from "../src/state/chat-effects.js";
import {
  openStateForEnvironment,
  SessionRepository,
  type StateConnection,
} from "../src/state/index.js";

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return { ...original, lstatSync: vi.fn(original.lstatSync), statSync: vi.fn(original.statSync) };
});

const lstat = vi.mocked(lstatSync);
const stat = vi.mocked(statSync);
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
  lstat.mockReset();
  stat.mockReset();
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
  expect(stdout).toMatch(/^\{/u);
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

function startProcess(
  args: readonly string[],
  start?: Promise<unknown>,
  options?: { readonly cwd?: string; readonly temp?: string },
) {
  const entry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const script =
    "process.stdin.once('data', async () => { const [entry, ...args] = process.argv.splice(1); const {runCli} = await import(entry); process.exitCode = await runCli(args); });";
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
      cwd: options?.cwd ?? cwd,
      env: {
        ...environment,
        PATH: process.env.PATH ?? "",
        TSX_DISABLE_CACHE: "1",
        ...(options?.temp ? { TMPDIR: options.temp, TMP: options.temp, TEMP: options.temp } : {}),
      },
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
    const [beforeDb, beforeWal] = [readFileSync(dbPath), readFileSync(dbPath + "-wal")];
    const report = await status();
    const result = { availability: "eligible", decision: { status: "absent" } };
    expect(report).toMatchObject({ code: 0, result });
    const [afterDb, afterWal] = [readFileSync(dbPath), readFileSync(dbPath + "-wal")];
    expect(afterDb.equals(beforeDb), "state.db mudou").toBe(true);
    expect(afterWal.equals(beforeWal), "state.db-wal mudou").toBe(true);
    expect(readFileSync(file, "utf8")).toBe("untouched");
    for (const value of [scratch, file, secret, pending, "untouched"])
      expect(report.stdout + report.stderr).not.toContain(value);
    expect(profile().prepare("SELECT * FROM chat_supervision_decisions").all()).toEqual([]);
  });

  it("vê posse antes do primeiro efeito e preserva a ausência e a consulta histórica", async () => {
    seed();
    const task = await selected();
    expect((await decide("pause", task, "none")).result.decision?.status).toBe("paused");
    const db = profile();
    const fresh = "session-before-effects";
    new SessionRepository(db).createSession({ id: fresh, cwd });
    const firstOwner = new ChatEffects(db, fresh);
    firstOwner.claim();
    try {
      expect(await startProcess(["status", "--session", fresh])).toEqual({
        code: 0,
        result: { availability: "active", decision: { status: "absent" } },
      });
    } finally {
      firstOwner.release(false, null);
    }
    const owner = new ChatEffects(db, session);
    owner.claim();
    owner.release(true, pending);
    owner.claim();
    try {
      const active = await startProcess(["status", "--session", session]);
      expect(active).toEqual({
        code: 0,
        result: { availability: "active", decision: { status: "absent" } },
      });
      expect(await startProcess(["status", "--session", "missing-session"])).toEqual({
        code: 0,
        result: { availability: "absent", decision: { status: "absent" } },
      });
      expect(await startProcess(["status", "--session", session, "--task", task])).toMatchObject({
        code: 0,
        result: { availability: "absent", decision: { status: "paused" } },
      });
    } finally {
      owner.release(false, null);
    }
    expect((await status()).result.availability).toBe("absent");
  }, 15_000);

  it("consulta após fechar a última conexão sem recriar WAL ou SHM", async () => {
    seed();
    const task = await selected();
    const paused = await decide("pause", task, "none");
    connection?.close();
    connection = undefined;
    const stateFiles = () =>
      readdirSync(dirname(dbPath)).filter((name) => name.startsWith("state.db"));
    expect(stateFiles()).toEqual(["state.db"]);
    const before = readFileSync(dbPath);
    expect(await startProcess(["status", "--session", session, "--task", task])).toEqual({
      code: 0,
      result: { availability: "eligible", task, decision: paused.result.decision },
    });
    expect(stateFiles()).toEqual(["state.db"]);
    expect(readFileSync(dbPath)).toEqual(before);
  });

  it.each([
    "raiz",
    "subpasta",
    "atalho",
    "perfil",
    "consulta-na-tarefa",
    "consulta-na-outra-pasta",
    "temporário-ausente",
  ])(
    "preserva a evidência e os diretórios com temporários apontados para %s",
    async (location) => {
      seed();
      connection?.close();
      connection = undefined;
      const nested = join(cwd, "nested");
      const alias = join(scratch, "alias");
      const external = join(scratch, "outside");
      mkdirSync(nested);
      mkdirSync(external);
      symlinkSync(cwd, alias, "dir");
      const profileDir = dirname(dbPath);
      const host = location.startsWith("consulta-") ? external : cwd;
      const paths = new Map([
        ["raiz", cwd],
        ["subpasta", nested],
        ["atalho", alias],
        ["perfil", profileDir],
        ["consulta-na-tarefa", cwd],
        ["consulta-na-outra-pasta", external],
        ["temporário-ausente", join(scratch, "not-created")],
      ]);
      const temp = paths.get(location);
      if (!temp) throw new Error("missing synthetic temporary directory");
      const args = ["status", "--session", session];
      const bytes = () => readFileSync(dbPath);
      const folders = () =>
        [cwd, nested, profileDir, external].map((path) => {
          const { ctimeNs, mtimeNs } = statSync(path, { bigint: true });
          return [ctimeNs, mtimeNs, readdirSync(path)];
        });
      const initial = folders();
      const original = bytes();
      const diagnosis = await startProcess(args, undefined, { cwd: host, temp });
      expect(diagnosis).toMatchObject({
        code: 0,
        result: { availability: host === cwd ? "eligible" : "inconclusive" },
      });
      expect(folders()).toEqual(initial);
      expect(bytes()).toEqual(original);
      const task =
        diagnosis.result.availability === "eligible"
          ? (diagnosis.result.task as string)
          : await selected();
      const enabled = await decide("enable", task, "none", ...flags);
      expect(enabled).toMatchObject({ code: 0, result: { decision: { status: "enabled" } } });
      const afterConsent = folders();
      const recorded = bytes();
      const explicit = ["status", "--session", session, "--task", task];
      expect(await startProcess(explicit, undefined, { cwd: host, temp })).toMatchObject({
        code: 0,
        result: {
          availability: host === cwd ? "eligible" : "inconclusive",
          decision: { status: host === cwd ? "enabled" : "blocked" },
        },
      });
      expect(folders()).toEqual(afterConsent);
      expect(bytes()).toEqual(recorded);
      expect(await startProcess(explicit, undefined, { temp: external })).toMatchObject({
        code: 0,
        result: { availability: "eligible", task, decision: enabled.result.decision },
      });
      expect(folders()).toEqual(afterConsent);
      // Uma mudança real na raiz continua invalidando a evidência.
      writeFileSync(join(cwd, "new-file"), "changed locally");
      expect((await status("--task", task)).result.decision?.status).toBe("blocked");
    },
    15_000,
  );

  function setupProfile(layout: string, named: boolean, opened: boolean) {
    const home = layout === "subpasta" ? join(cwd, "data") : join(scratch, "profile");
    environment.LOHRA_HOME = home;
    if (named) environment.LOHRA_PROFILE = "review";
    const directory = named ? join(home, "profiles", "review") : home;
    dbPath = join(directory, "state.db");
    if (layout === "mesma" || layout === "atalho") {
      cwd = directory;
      file = join(cwd, "private-delivery");
    }
    seed();
    if (!opened) {
      connection?.close();
      connection = undefined;
    }
    if (layout === "atalho") {
      const alias = join(scratch, "profile-alias");
      symlinkSync(cwd, alias, "dir");
      cwd = alias;
    }
  }
  function unchangedProfile() {
    const directory = dirname(dbPath);
    const { ctimeNs, mtimeNs } = statSync(directory, { bigint: true });
    const entries = readdirSync(directory);
    const state = entries.filter((name) => name.startsWith("state.db"));
    return [ctimeNs, mtimeNs, entries, state.map((name) => readFileSync(join(directory, name)))];
  }

  it.each([
    ["mesma", false, false],
    ["mesma", true, true],
    ["atalho", false, true],
    ["atalho", true, false],
  ] as const)(
    "recusa antes de abrir para escrita (%s, nomeado=%s, aberto=%s)",
    async (layout, named, opened) => {
      setupProfile(layout, named, opened);
      const before = unchangedProfile();
      const report = await status();
      expect(report.result).toMatchObject({ availability: "inconclusive", reason: "profile_root" });
      const reference = report.result.task as string;
      expect(await decide("enable", reference, "none", ...flags)).toMatchObject({
        code: 1,
        result: { error: "CHAT_SUPERVISION_PROFILE_ROOT" },
      });
      expect(unchangedProfile()).toEqual(before);
      expect(report.stdout + report.stderr).not.toContain(dirname(dbPath));
    },
  );

  it.each([false, true])("permite habilitar o perfil em subpasta (nomeado=%s)", async (named) => {
    setupProfile("subpasta", named, false);
    const task = await selected();
    const enabled = await decide("enable", task, "none", ...flags);
    expect(enabled).toMatchObject({ code: 0, result: { decision: { status: "enabled" } } });
    expect((await status("--task", task)).result.decision).toEqual(enabled.result.decision);
  });

  it("conserva a decisão anterior bloqueada e permite reduzi-la", async () => {
    setupProfile("mesma", true, true);
    const db = profile();
    const directory = statSync(dirname(dbPath), { bigint: true });
    const disk = statSync(dbPath, { bigint: true });
    const birth = process.platform === "darwin" ? [directory.birthtimeNs, disk.birthtimeNs] : [];
    const profileId = createHash("sha256")
      .update([directory.dev, directory.ino, disk.dev, disk.ino, ...birth].join(":"))
      .digest("hex");
    const revision = "84fe4246-d444-41c3-896d-96bd2ccf13be";
    db.prepare(
      "INSERT INTO chat_supervision_decisions VALUES (?, ?, ?, ?, 'enabled', ?, ?, 1, 100)",
    ).run(profileId, session, pending, revision, "a".repeat(64), Date.now() + 60_000);
    connection?.close();
    connection = undefined;
    const before = unchangedProfile();
    const report = await status();
    const reference = report.result.task as string;
    expect(report.result.decision).toEqual({
      status: "blocked",
      reason: "profile_root",
      revision,
    });
    cwd = join(scratch, "consulta");
    mkdirSync(cwd);
    expect((await status("--task", reference)).result).toMatchObject({
      availability: "inconclusive",
      reason: "profile_root",
    });
    expect((await decide("enable", reference, revision, ...flags)).result.error).toBe(
      "CHAT_SUPERVISION_PROFILE_ROOT",
    );
    cwd = dirname(dbPath);
    expect(unchangedProfile()).toEqual(before);
    const paused = await decide("pause", reference, revision);
    const revoked = await decide("revoke", reference, paused.result.decision?.revision as string);
    expect(paused.result.decision?.status).toBe("paused");
    expect(revoked.result.decision?.status).toBe("revoked");
  });

  it("vê a pendência mais recente em checkpoint parcial sem alterar main, WAL ou SHM", async () => {
    const db = profile();
    db.pragma("wal_autocheckpoint=0");
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.exec("INSERT INTO state_meta(key,value) VALUES('proof','1'||hex(zeroblob(65536)))");
    const oldReader = new Database(dbPath, { readonly: true });
    try {
      oldReader.exec("BEGIN");
      oldReader.prepare("SELECT value FROM state_meta WHERE key='proof'").get();
      seed();
      db.exec("UPDATE state_meta SET value='2'||hex(randomblob(65536)) WHERE key='proof'");
      const [checkpoint] = db.pragma("wal_checkpoint(PASSIVE)") as {
        log: bigint;
        checkpointed: bigint;
      }[];
      expect(checkpoint?.checkpointed).toBeGreaterThan(0);
      expect(checkpoint?.checkpointed).toBeLessThan(checkpoint?.log ?? 0n);
      const bytes = () => ["", "-wal", "-shm"].map((suffix) => readFileSync(dbPath + suffix));
      const before = bytes();
      expect(await startProcess(["status", "--session", session])).toMatchObject({
        code: 0,
        result: { availability: "eligible", decision: { status: "absent" } },
      });
      expect(bytes()).toEqual(before);
    } finally {
      oldReader.close();
    }
  });

  it("preserva a versão confirmada enquanto há frames sem commit no WAL", async () => {
    seed();
    const db = profile();
    db.pragma("wal_autocheckpoint=0");
    db.pragma("cache_size=1");
    const before = statSync(dbPath + "-wal").size;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("UPDATE chat_effects SET receipt = NULL WHERE session_id = ?").run(session);
      db.exec("INSERT INTO state_meta(key,value) VALUES('spill', hex(zeroblob(262144)))");
      expect(statSync(dbPath + "-wal").size).toBeGreaterThan(before);
      expect(await startProcess(["status", "--session", session])).toMatchObject({
        code: 0,
        result: { availability: "eligible", decision: { status: "absent" } },
      });
    } finally {
      db.exec("ROLLBACK");
    }
  });

  it("consolida vários commits com redução e crescimento lógico iguais ao SQLite", async () => {
    // Rode a CLI primeiro para que o controle negativo também execute na
    // base da PR, que ainda não tem o leitor ou o comando de supervisão.
    expect(await status()).toMatchObject({ code: 0, result: { availability: "absent" } });
    const { withChatSupervisionSnapshot } =
      await import("../src/state/chat-supervision-snapshot.js");
    mkdirSync(dirname(dbPath));
    const db = new Database(dbPath);
    try {
      db.defaultSafeIntegers(true);
      db.pragma("auto_vacuum=FULL");
      db.exec("CREATE TABLE fixture (id INTEGER PRIMARY KEY, content BLOB)");
      db.pragma("journal_mode=WAL");
      db.pragma("wal_autocheckpoint=0");
      db.exec("INSERT INTO fixture VALUES (1, zeroblob(65536))");
      db.pragma("wal_checkpoint(TRUNCATE)");
      const contents = (database: Database.Database) => ({
        pages: database.pragma("page_count", { simple: true }) as bigint,
        rows: database.prepare("SELECT id, length(content) AS size FROM fixture ORDER BY id").all(),
      });
      const bytes = () => ["", "-wal", "-shm"].map((suffix) => readFileSync(dbPath + suffix));
      const initial = contents(db);
      function verify() {
        const expected = contents(db);
        const original = bytes();
        expect(
          withChatSupervisionSnapshot(dbPath, (snapshot) => {
            expect(snapshot.pragma("temp_store", { simple: true })).toBe(2n);
            return contents(snapshot);
          }),
        ).toEqual(expected);
        expect(bytes()).toEqual(original);
        return expected;
      }

      db.exec("DELETE FROM fixture");
      expect(verify().pages).toBeLessThan(initial.pages);
      db.exec("INSERT INTO fixture VALUES (2, zeroblob(131072))");
      db.exec("INSERT INTO fixture VALUES (3, zeroblob(65536))");
      const expanded = verify();
      expect(expanded.pages).toBeGreaterThan(initial.pages);

      const separate = join(scratch, "wal-without-index");
      mkdirSync(separate);
      const other = join(separate, "state.db");
      writeFileSync(other, readFileSync(dbPath));
      writeFileSync(other + "-wal", readFileSync(dbPath + "-wal"));
      expect(withChatSupervisionSnapshot(other, contents)).toEqual(expanded);
      expect(readdirSync(separate)).toEqual(["state.db", "state.db-wal"]);
    } finally {
      db.close();
    }
  });

  it("limita as tentativas quando o WAL muda e não confunde incerteza com ausência", async () => {
    seed();
    const wal = realpathSync.native(dbPath + "-wal");
    const original = lstat.getMockImplementation();
    if (!original) throw new Error("expected original lstat");
    let observations = 0;
    lstat.mockImplementation((...args) => {
      const entry = original(...args);
      if (args[0] !== wal || !entry || !("mtimeNs" in entry)) return entry;
      observations++;
      // O subprocesso lê a primeira observação real. A confirmação
      // posterior simula um novo WAL para cada tentativa.
      return observations % 2 === 0 ? Object.assign(entry, { mtimeNs: entry.mtimeNs + 1n }) : entry;
    });
    const report = await status();
    expect(report).toMatchObject({
      code: 0,
      result: { availability: "inconclusive", reason: "snapshot", decision: { status: "absent" } },
    });
    expect(observations).toBe(4);
    expect(report.stdout + report.stderr).not.toContain(wal);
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
    const root = realpathSync.native(cwd);
    const actualStat = stat.getMockImplementation();
    if (!actualStat) throw new Error("expected original stat");
    stat.mockImplementation((...args) => {
      const entry = actualStat(...args);
      return args[0] === root && entry && typeof entry.mode === "bigint"
        ? Object.assign(entry, { mode: entry.mode ^ 0o200n })
        : entry;
    });
    expect((await decide("enable", task, "none", ...flags, ...source)).code).toBe(1);
    stat.mockImplementation(actualStat);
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

  it("permite retirar a decisão anterior após a pendência desaparecer, sem atingir a tarefa nova", async () => {
    seed();
    const old = await selected();
    const first = await decide("enable", old, "none", ...flags);
    const owner = new ChatEffects(profile(), session);
    owner.claim();
    owner.release(true, pending);
    seed({ task: "new-pending" });
    const report = await status("--task", old);
    expect(report.result).toMatchObject({
      availability: "absent",
      decision: { status: "blocked" },
    });
    const revoked = await decide("revoke", old, first.result.decision?.revision as string);
    expect(revoked.result.decision?.status).toBe("revoked");
    expect((await status()).result.decision).toEqual({ status: "absent" });
    expect(
      profile()
        .prepare("SELECT pending FROM chat_effects WHERE session_id = ?")
        .pluck()
        .get(session),
    ).toBe("new-pending");
  });

  it("recusa uma referência de outro perfil ou sessão mesmo com IDs de tarefa iguais", async () => {
    seed();
    const task = await selected();
    seed({ id: "session-b" });
    expect(
      await cli("enable", "--session", "session-b", "--task", task, "--revision", "none", ...flags),
    ).toMatchObject({ code: 1, result: { error: "CHAT_SUPERVISION_EVIDENCE" } });

    const first = connection;
    connection = undefined;
    const home = environment.LOHRA_HOME as string;
    environment = { ...environment, LOHRA_HOME: join(home, "profiles", "clean") };
    try {
      seed();
    } finally {
      (connection as StateConnection | undefined)?.close();
      connection = first;
      environment = { ...environment, LOHRA_HOME: home };
    }
    expect(await decide("enable", task, "none", "--profile", "clean", ...flags)).toMatchObject({
      code: 1,
      result: { error: "CHAT_SUPERVISION_EVIDENCE" },
    });
    expect(await status("--profile", "clean")).toMatchObject({
      code: 0,
      result: { availability: "eligible", decision: { status: "absent" } },
    });
  });

  it("mantém o diagnóstico legado e não migra em consulta ou adesão", async () => {
    seed();
    const task = await selected();
    profile().exec("DROP TABLE chat_supervision_decisions");
    const [beforeDb, beforeWal] = [readFileSync(dbPath), readFileSync(dbPath + "-wal")];
    const result = { availability: "inconclusive", decision: { status: "absent" } };
    expect((await status()).result).toMatchObject(result);
    expect((await decide("enable", task, "none", ...flags)).result.error).toBe(
      "CHAT_SUPERVISION_STATE",
    );
    const [afterDb, afterWal] = [readFileSync(dbPath), readFileSync(dbPath + "-wal")];
    expect(afterDb.equals(beforeDb), "state.db mudou").toBe(true);
    expect(afterWal.equals(beforeWal), "state.db-wal mudou").toBe(true);
  }, 15_000); // 3 inspeções, até 2 cópias de 2 s cada, mais 3 s de margem.

  it("recusa adesão quando um processo assume a posse depois da consulta", async () => {
    seed();
    const task = await selected();
    const db = profile();
    const owner = new ChatEffects(db, session);
    owner.claim();
    try {
      expect((await decide("enable", task, "none", ...flags)).result.error).toBe(
        "CHAT_SESSION_BUSY",
      );
      expect(db.prepare("SELECT * FROM chat_supervision_decisions").all()).toEqual([]);
    } finally {
      owner.release(false, pending);
    }
  });

  it.each(["0", "-1", "1.5", "999999999999999999999"])(
    "recusa um teto de tokens inválido %s antes de abrir o perfil",
    async (tokens) => {
      expect(
        await decide(
          "enable",
          "a".repeat(64),
          "none",
          "--minutes",
          "2",
          "--restarts",
          "3",
          "--tokens",
          tokens,
        ),
      ).toMatchObject({ code: 2, result: { error: "CHAT_SUPERVISION_INVALID_ARGUMENTS" } });
      expect(existsSync(dbPath)).toBe(false);
    },
  );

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
