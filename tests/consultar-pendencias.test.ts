import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runCli } from "../src/cli.js";
import { applicationSchema } from "../src/state/schema.js";
import { fixtureRoot } from "./helpers/windows-auth-fixtures.js";

let cwd: string;
let home: string;
let path: string;
const empty = { pending_effects: [], truncated: false };
const probe = vi.fn(() => Promise.resolve(false));

beforeEach(() => {
  cwd = fixtureRoot("lohra-pending-");
  home = join(cwd, "home");
  path = join(home, "state.db");
  probe.mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
});

function database(name = path, schema = applicationSchema) {
  mkdirSync(dirname(name), { recursive: true });
  const db = new Database(name);
  db.exec(schema);
  return db;
}

function pending(db: Database.Database, id: string, pid: number | null = null) {
  db.prepare("INSERT INTO chat_effects VALUES (?, ?, ?, ?, ?)").run(
    id,
    pid === null ? null : "private-holder",
    pid,
    "private-ack",
    '{"path":"private-file"}',
  );
}

async function cli(args: string[], env: Record<string, string> = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(args, {
    cwd,
    environment: { HOME: cwd, LOHRA_HOME: home, ...env },
    stdout: (s) => stdout.push(s),
    stderr: (s) => stderr.push(s),
    probeOllama: probe,
  });
  return { code, stdout: stdout.join(""), stderr: stderr.join("") };
}

async function list(...args: string[]) {
  const result = await cli(["doctor", "--pending-effects", "--json", ...args]);
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect(probe).not.toHaveBeenCalled();
  return JSON.parse(result.stdout) as {
    pending_effects: { session_id: string; active: boolean }[];
    truncated: boolean;
  };
}

async function fail() {
  const result = await cli(["doctor", "--pending-effects", "--json"]);
  expect(result.code).not.toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    error: expect.stringContaining("PENDING_EFFECTS") as unknown,
  });
  expect(result.stdout + result.stderr).not.toContain("private");
  expect(result.stdout + result.stderr).not.toContain(home);
  expect(probe).not.toHaveBeenCalled();
}

describe("doctor --pending-effects (#1183)", () => {
  it("explica a flag sem mudar o diagnóstico normal", async () => {
    expect((await cli(["doctor", "--help"])).stdout).toContain("--pending-effects");
    const normal = await cli(["doctor", "--json"]);
    expect(probe).toHaveBeenCalledOnce();
    expect(JSON.parse(normal.stdout)).toMatchObject({ checks: expect.any(Array) as unknown });
    expect((await cli(["doctor", "--pending-effects", "--ack-effects", "private"])).code).toBe(2);
  });

  it("não cria perfil, banco nem tabela de efeitos em esquema antigo", async () => {
    expect(await list("--profile", "novo")).toEqual(empty);
    expect(existsSync(home)).toBe(false);
    database(path, "CREATE TABLE legacy (id)").close();
    const original = readFileSync(path);
    expect(await list()).toEqual(empty);
    expect(readFileSync(path)).toEqual(original);
    expect(readdirSync(home)).toEqual(["state.db"]);
    const text = await cli(["doctor", "--pending-effects"]);
    expect(text).toMatchObject({ code: 0, stdout: "No pending effects.\n" });
  });

  it("lê apenas o perfil do chat e não divulga PID, recibo ou confirmação", async () => {
    const db = database();
    pending(db, "base");
    db.close();
    const other = database(join(home, "profiles", "equipe", "state.db"));
    pending(other, "ativa", process.pid);
    pending(other, "pendente");
    other
      .prepare("INSERT INTO chat_effects (session_id,holder,pid) VALUES (?,?,?)")
      .run("sem-efeito", "private-holder", process.pid);
    other.close();
    expect(await list()).toEqual({
      pending_effects: [{ session_id: "base", active: false }],
      truncated: false,
    });
    const wanted = {
      pending_effects: [
        { session_id: "ativa", active: true },
        { session_id: "pendente", active: false },
      ],
      truncated: false,
    };
    expect(await list("--profile", "equipe")).toEqual(wanted);
    writeFileSync(join(home, ".env"), "LOHRA_PROFILE=equipe\n");
    expect(await list()).toEqual(wanted);
    const text = await cli(["doctor", "--pending-effects"]);
    expect(text).toEqual({
      code: 0,
      stdout: "ativa\towner may be active\npendente\tno active owner detected\n",
      stderr: "",
    });
    expect(await list("--profile", "novo")).toEqual(empty);
    expect(probe).not.toHaveBeenCalled();
  });

  it("não considera livre o PID de uma sondagem inconclusiva", async () => {
    const db = database();
    pending(db, "alfa", process.pid);
    db.close();
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("private"), { code: "EPERM" });
    });
    expect(await list()).toEqual({
      pending_effects: [{ session_id: "alfa", active: true }],
      truncated: false,
    });
    expect(kill).toHaveBeenCalledWith(process.pid, 0);
  });

  it("limita a 100, ordena e sinaliza a linha excedente nos dois formatos", async () => {
    const db = database();
    try {
      db.transaction(() => {
        for (let i = 99; i >= 0; i--) pending(db, "s" + String(i).padStart(3, "0"));
      })();
      const full = await list();
      expect(full.pending_effects).toHaveLength(100);
      expect(full.truncated).toBe(false);
      pending(db, "s100");
      expect(await list()).toEqual({ ...full, truncated: true });
      const { stdout } = await cli(["doctor", "--pending-effects"]);
      expect(stdout).toMatch(/^s000\t/);
      expect(stdout).toContain("s099\t");
      expect(stdout).not.toContain("s100");
      expect(stdout).toContain("truncated");
    } finally {
      db.close();
    }
  });

  it.each(["directory", "corrupt", "empty", "wrong schema", "view"])(
    "recusa %s sem revelar dados",
    async (kind) => {
      mkdirSync(home);
      if (kind === "directory") mkdirSync(path);
      if (kind === "corrupt" || kind === "empty")
        writeFileSync(path, kind === "empty" ? "" : "private-corrupt");
      if (kind === "wrong schema")
        database(path, "CREATE TABLE chat_effects (private TEXT)").close();
      if (kind === "view")
        database(
          path,
          "CREATE VIEW chat_effects AS SELECT 'private' AS session_id, NULL AS holder, NULL AS pid, 'private-ack' AS pending",
        ).close();
      await fail();
    },
  );

  it.each([
    ["private\nforged", null, null, "ack"],
    ["private/target", null, null, "ack"],
    ["private", null, null, ""],
    ["private", "owner", null, "ack"],
    ["private", null, 42, "ack"],
    ["private", "owner", 0, "ack"],
    ["private", "owner", 1.5, "ack"],
    ["private", "owner", 2147483648, "ack"],
    ["private", "owner", "invalid", "ack"],
  ])(
    "não publica resultado parcial com dados inválidos (%j, %j, %j, %j)",
    async (session, holder, pid, ack) => {
      const db = database(
        path,
        "CREATE TABLE chat_effects (session_id,holder,pid,pending,receipt)",
      );
      pending(db, "alfa");
      db.prepare("INSERT INTO chat_effects VALUES (?,?,?,?,NULL)").run(session, holder, pid, ack);
      db.close();
      await fail();
    },
  );

  it("não altera o banco nem acrescenta frames a um WAL já fechado", async () => {
    const db = database();
    db.pragma("journal_mode = WAL");
    pending(db, "interrompida");
    db.close();
    const original = readFileSync(path);
    expect(await list()).toEqual({
      pending_effects: [{ session_id: "interrompida", active: false }],
      truncated: false,
    });
    expect(readFileSync(path)).toEqual(original);
    // SQLite pode criar o índice compartilhado e um WAL vazio ao abrir para leitura.
    if (existsSync(path + "-wal")) expect(readFileSync(path + "-wal")).toHaveLength(0);
  });

  it("descobre pelo WAL, detecta SIGKILL e deixa a conciliação para chat --session", async () => {
    const file = join(cwd, "entrega.txt");
    let ready: () => void;
    const written = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const server = createServer((req, res) => {
      req.resume();
      if (req.method !== "POST") {
        res.end('{"models":[]}');
        return;
      }
      if (existsSync(file)) {
        ready();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "write",
                    type: "function",
                    function: {
                      name: "write_file",
                      arguments: JSON.stringify({ path: "entrega.txt", content: "confirmado" }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing port");
      const url = "http://127.0.0.1:" + String(address.port);
      const env = {
        HOME: cwd,
        USERPROFILE: cwd,
        LOHRA_HOME: home,
        CODEX_HOME: join(cwd, ".codex"),
        PATH: process.env.PATH ?? "",
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        TMPDIR: cwd,
        TMP: cwd,
        TEMP: cwd,
        LOHRA_NO_WIZARD: "1",
        LOHRA_PROVIDER_BASE_URL: url + "/v1",
        LOHRA_OLLAMA_CONNECT_URL: url + "/tags",
      };
      const flags = ["chat", "--json", "--no-input", "--provider", "ollama", "--model", "probe"];
      const child = spawn(
        process.execPath,
        [
          "--import",
          import.meta.resolve("tsx"),
          fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
          ...flags,
          "write",
        ],
        { cwd, env, timeout: 20000 },
      );
      const closed = once(child, "close");
      let id: string;
      try {
        await Promise.race([
          written,
          closed.then(() => {
            throw new Error("chat stopped early");
          }),
        ]);
        const active = await list();
        id = active.pending_effects[0]?.session_id ?? "";
        expect(id).toMatch(/^[a-f0-9]{32}$/u);
        expect(active).toEqual({
          pending_effects: [{ session_id: id, active: true }],
          truncated: false,
        });
      } finally {
        child.kill("SIGKILL");
        await closed;
      }
      const db = readFileSync(path);
      const wal = readFileSync(path + "-wal");
      expect(wal.length).toBeGreaterThan(0);
      expect(await list()).toEqual({
        pending_effects: [{ session_id: id, active: false }],
        truncated: false,
      });
      expect(readFileSync(path)).toEqual(db);
      expect(readFileSync(path + "-wal")).toEqual(wal);
      server.removeAllListeners("request");
      server.on("request", (req, res) => {
        req.resume();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          req.method === "POST"
            ? '{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"done"}}]}'
            : '{"models":[]}',
        );
      });
      const resumed = await cli([...flags, "--session", id, "continue"], env);
      expect(resumed.code).toBe(0);
      expect(JSON.parse(resumed.stdout)).toMatchObject({
        session_id: id,
        recovery: { status: "reconciled" },
      });
      expect(readFileSync(file, "utf8")).toBe("confirmado");
      probe.mockClear();
      expect(await list()).toEqual(empty);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    }
  }, 30000);
});

describe("privacidade antes de consultar o banco (#1183)", () => {
  const secret = "private-ack";
  const flag = "--pending-effects";

  for (const json of [false, true]) {
    const mode = json ? "JSON" : "texto";
    const output = json ? ["--json"] : [];

    function expectFailure(result: Awaited<ReturnType<typeof cli>>, error: string, code: number) {
      expect(result.code).toBe(code);
      expect(result.stderr).toBe(error + "\n");
      if (json) expect(JSON.parse(result.stdout)).toEqual({ error });
      else expect(result.stdout).toBe("");
      expect(probe).not.toHaveBeenCalled();
    }

    it.each([
      [flag, "--ack-effects", secret],
      ["--ack-effects", secret, flag],
      ["--ack-effects=" + secret, flag],
      [flag, flag, "--extra=" + secret],
      [secret, flag],
      ["--pe", "--", secret],
      ["--", flag, secret],
      [flag + "=" + secret],
      ["--pending=" + secret],
      ["--no-input=" + secret, flag],
      ["--profile", flag, secret],
      [flag, "--p"],
    ])("recusa sem ecoar os argumentos em " + mode + " (caso %#)", async (...args) => {
      // JSON before '--', but after any option that can stop the parser early.
      const tail = args.includes("--") ? [...output, ...args] : [...args, ...output];
      const result = await cli(["doctor", ...tail]);
      expectFailure(result, "PENDING_EFFECTS_INVALID_ARGUMENTS", 2);
      expect(existsSync(home)).toBe(false);
    });

    it("omite o perfil inválido dos argumentos e do ambiente em " + mode, async () => {
      for (const extra of [["--profile", "../" + secret], ["--p=../" + secret], []]) {
        const result = await cli(["doctor", ...extra, flag, ...output], {
          LOHRA_PROFILE: "../" + secret,
        });
        expectFailure(result, "PENDING_EFFECTS_INVALID_PROFILE", 2);
      }
      mkdirSync(home);
      writeFileSync(join(home, ".env"), "LOHRA_PROFILE=../" + secret + "\n");
      expectFailure(await cli(["doctor", flag, ...output]), "PENDING_EFFECTS_INVALID_PROFILE", 2);
    });

    it("mantém a falha de acesso ao ambiente sem divulgar o caminho em " + mode, async () => {
      const parent = join(cwd, secret);
      writeFileSync(parent, "regular file");
      const result = await cli(["doctor", flag, ...output], {
        // Windows may report a regular file used as a directory as ENOENT.
        LOHRA_HOME: process.platform === "win32" ? parent + "\0" : join(parent, "blocked"),
      });
      expectFailure(result, "PENDING_EFFECTS_ENV_READ_FAILED", 1);
    });
  }

  it("preserva --p como perfil no doctor comum e na consulta local", async () => {
    const db = database(join(home, "profiles", "equipe", "state.db"));
    pending(db, "do-perfil");
    db.close();
    for (const args of [["--p", "equipe"], ["--p=equipe"]]) {
      expect(await list(...args)).toEqual({
        pending_effects: [{ session_id: "do-perfil", active: false }],
        truncated: false,
      });
    }
    for (const args of [["--p", "equipe"], ["--p=equipe"]]) {
      const normal = await cli(["doctor", ...args, "--json"]);
      expect(JSON.parse(normal.stdout)).toMatchObject({
        environment: { active_profile: "equipe" },
      });
    }
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("preserva o separador de opções e o prefixo JSON nos erros", async () => {
    const text = await cli(["doctor", flag, "--", "--json", secret]);
    expect(text).toEqual({ code: 2, stdout: "", stderr: "PENDING_EFFECTS_INVALID_ARGUMENTS\n" });
    const json = await cli(["doctor", "--js", "--pe", secret]);
    expect(JSON.parse(json.stdout)).toEqual({ error: "PENDING_EFFECTS_INVALID_ARGUMENTS" });
    expect(probe).not.toHaveBeenCalled();
  });
});
