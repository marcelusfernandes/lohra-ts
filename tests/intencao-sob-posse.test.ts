import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runPendingEffects } from "../src/doctor/pending-effects.js";
import { ChatEffects } from "../src/state/chat-effects.js";
import { chatWriteRoot, type ChatWriteRequest } from "../src/state/chat-intent.js";
import {
  openStateForEnvironment,
  stateDatabasePath,
  type StateConnection,
} from "../src/state/index.js";

const session = "local";
const id = "pendencia";
const receipt = '{"target":"entrega"}';
const request = "  Escreva e releia a entrega privada.\n";
const ttl = 24 * 60 * 60 * 1000;
const lost = "CHAT_EFFECT_FENCE_LOST";
const invalid = "CHAT_EFFECT_INTENT_INVALID";
let home: string;
let input: ChatWriteRequest;
const connections: StateConnection[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lohra-intencao-"));
  input = {
    cwd: home,
    request,
    contractDigest: "b".repeat(64),
    obligations: ["write_file", "read_file"],
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const connection of connections.splice(0)) connection.close();
  rmSync(home, { recursive: true, force: true });
});

function open(profile = "", sessionId = session) {
  const connection = openStateForEnvironment({
    LOHRA_HOME: home,
    ...(profile ? { LOHRA_PROFILE: profile } : {}),
  });
  connections.push(connection);
  const db = connection.database;
  const lease = new ChatEffects(db, sessionId);
  return { lease, db };
}

function snapshot(db: Database.Database) {
  return db.prepare("SELECT * FROM chat_effects WHERE session_id=?").get(session);
}

function doctor(active: boolean) {
  let stdout = "";
  let stderr = "";
  const code = runPendingEffects(["--pending-effects", "--json"], {
    environment: { LOHRA_HOME: home },
    stdout: (data) => {
      stdout += data;
    },
    stderr: (data) => {
      stderr += data;
    },
  });
  expect({ code, stderr, data: JSON.parse(stdout) as unknown }).toEqual({
    code: 0,
    stderr: "",
    data: { pending_effects: [{ session_id: session, active }], truncated: false },
  });
}

describe("intenção privada sob a posse da sessão (#1256)", () => {
  it("mantém o pedido exato e a raiz física fora de claim, doctor, recibo e histórico", () => {
    const link = join(home, "atalho");
    symlinkSync(home, link);
    const { lease, db } = open();
    const now = vi.spyOn(Date, "now").mockReturnValue(1700000000000);
    expect(lease.claim()).toEqual({ pending: null, receipt: null });
    lease.reserveWrite(id, { ...input, cwd: link });
    expect(snapshot(db)).toMatchObject({ pending: id, receipt: null });
    const state = lease.readIntent(id);
    expect(state).toEqual({
      status: "pending",
      intent: {
        version: 1,
        sessionId: session,
        pending: id,
        createdAtMs: now(),
        root: realpathSync.native(home),
        rootIdentity: expect.stringMatching(/^[a-f0-9]{64}$/u) as unknown,
        request,
        contractDigest: input.contractDigest,
        obligations: input.obligations,
      },
    });
    lease.record(id, receipt);
    expect(snapshot(db)).toMatchObject({ receipt });
    expect(lease.readIntent(id)).toEqual(state);
    doctor(true);
    lease.release(false, id);
    doctor(false);
    const next = open().lease;
    expect(next.claim()).toEqual({ pending: id, receipt });
    expect(next.readIntent(id)).toEqual(state);
    expect(db.prepare("SELECT * FROM messages").all()).toEqual([]);
    expect(db.prepare("SELECT * FROM messages_fts").all()).toEqual([]);
  });

  it("impede associar a intenção à identidade de outra raiz ou pendência", () => {
    const { lease } = open();
    lease.claim();
    for (const bad of ["", session, "x".repeat(129), "a..b", "abc\0def"]) {
      expect(() => {
        lease.reserveWrite(bad, input);
      }).toThrow(invalid);
    }
    lease.reserveWrite(id, input);
    expect(() => lease.readIntent("outra")).toThrow(lost);
    const state = lease.readIntent(id);
    expect(state).toMatchObject({ intent: chatWriteRoot(home) });
    expect(state).not.toMatchObject({ intent: chatWriteRoot(tmpdir()) });
  });

  it("isola o perfil e a sessão mesmo sob o mesmo identificador de pendência", () => {
    const { lease } = open();
    lease.claim();
    lease.reserveWrite(id, { ...input, contractDigest: null, obligations: ["write_file"] });
    for (const other of [open("outro").lease, open("", "outra").lease]) {
      expect(other.claim()).toEqual({ pending: null, receipt: null });
      expect(() => other.readIntent(id)).toThrow(lost);
      other.reserve(id, null);
      expect(other.readIntent(id)).toEqual({ status: "absent" });
    }
    expect(lease.readIntent(id)).toMatchObject({ intent: { request, contractDigest: null } });
  });

  it("migra o banco antigo sem atribuir intenção nem perder pendências ou recibos", () => {
    const old = new Database(stateDatabasePath({ LOHRA_HOME: home }));
    old.exec(
      "CREATE TABLE chat_effects(session_id TEXT PRIMARY KEY, holder TEXT, pid INTEGER, pending TEXT, receipt TEXT)",
    );
    old.prepare("INSERT INTO chat_effects VALUES (?,NULL,NULL,?,?)").run(session, id, receipt);
    old.prepare("INSERT INTO chat_effects VALUES ('outra',NULL,NULL,?,NULL)").run(id);
    old.close();
    for (const [name, proof] of [
      [session, receipt],
      ["outra", null],
    ] as const) {
      const { lease, db } = open("", name);
      expect(lease.claim()).toEqual({ pending: id, receipt: proof });
      expect(lease.readIntent(id)).toEqual({ status: "absent" });
      expect(() => {
        lease.reserveWrite(id, input);
      }).toThrow(lost);
      lease.release(false, id);
      expect(
        db.prepare("SELECT pending, receipt FROM chat_effects WHERE session_id=?").get(name),
      ).toEqual({ pending: id, receipt: proof });
    }
  });

  it("uma reserva opaca invalida pedido e recibo, mesmo ao reutilizar a pendência", () => {
    const { lease, db } = open();
    lease.claim();
    lease.reserveWrite(id, input);
    lease.record(id, receipt);
    const previous = snapshot(db);
    expect(() => {
      lease.reserveWrite("outro", input);
    }).toThrow(lost);
    expect(snapshot(db)).toEqual(previous);
    lease.reserve(id, id);
    expect(snapshot(db)).toMatchObject({ pending: id, receipt: null, intent_json: null });
    expect(lease.readIntent(id)).toEqual({ status: "absent" });
  });

  it.each(["sucesso", "resolução"])("descarta o pedido ao encerrar por %s", (mode) => {
    const { lease, db } = open();
    lease.claim();
    lease.reserveWrite(id, input);
    lease.release(mode === "sucesso", id);
    if (mode === "resolução") {
      const other = open().lease;
      const previous = snapshot(db);
      expect(() => {
        other.acknowledge("errado");
      }).toThrow("CHAT_EFFECT_ID_MISMATCH");
      expect(snapshot(db)).toEqual(previous);
      other.acknowledge(id);
    }
    expect(snapshot(db)).toBeUndefined();
    expect(open().lease.claim()).toEqual({ pending: null, receipt: null });
  });

  it.each(["leitura", "adoção"])(
    "expira após 24h na %s sem renovar nem liberar a pendência",
    (mode) => {
      const { lease, db } = open();
      const start = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(start);
      lease.claim();
      lease.reserveWrite(id, input);
      lease.record(id, receipt);
      clock.mockReturnValue(start + ttl - 1);
      expect(lease.readIntent(id).status).toBe("pending");
      clock.mockReturnValue(start + ttl);
      const next = mode === "adoção" ? open().lease : lease;
      if (mode === "adoção") {
        lease.release(false, id);
        expect(next.claim()).toEqual({ pending: id, receipt });
        expect(JSON.stringify(snapshot(db), ["intent_json"])).not.toContain("privada");
      }
      expect(next.readIntent(id)).toEqual({ status: "expired" });
      expect(snapshot(db)).toMatchObject({ pending: id, receipt });
      expect(JSON.stringify(snapshot(db), ["intent_json"])).not.toContain("privada");
      clock.mockReturnValue(start);
      expect(next.readIntent(id)).toEqual({ status: "expired" });
      expect(() => {
        next.reserveWrite("outro", input);
      }).toThrow(lost);
    },
  );

  it("recusa o dono obsoleto inclusive para ler e para descartar intenção vencida", () => {
    const { lease, db } = open();
    lease.claim();
    lease.reserveWrite(id, input);
    db.exec("UPDATE chat_effects SET holder='novo'");
    const previous = snapshot(db);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + ttl);
    const write = vi.fn();
    for (const action of [
      () => lease.readIntent(id),
      () => {
        lease.reserveWrite(id, input);
      },
      () => {
        lease.reserve(id, id);
      },
      () => {
        lease.record(id, receipt);
      },
      () => {
        lease.commit(id, write);
      },
      () => {
        lease.release(true, id);
      },
    ])
      expect(action).toThrow(lost);
    expect(write).not.toHaveBeenCalled();
    expect(snapshot(db)).toEqual(previous);
  });

  it.each([
    "SELECT RAISE(ABORT, 'pedido privado')",
    "SELECT RAISE(IGNORE)",
    "UPDATE chat_effects SET holder='novo'",
  ])("preserva a linha inteira se falha a reserva (%s)", (failure) => {
    const { lease, db } = open();
    lease.claim();
    const before = snapshot(db);
    const phase = failure.startsWith("UPDATE") ? "AFTER" : "BEFORE";
    db.exec(
      `CREATE TRIGGER fail ${phase} UPDATE OF intent_json ON chat_effects BEGIN ${failure}; END`,
    );
    const dispatch = vi.fn();
    expect(() => {
      lease.reserveWrite(id, input);
      dispatch();
    }).toThrow(/^CHAT_EFFECT_[A-Z_]+$/u);
    expect(dispatch).not.toHaveBeenCalled();
    expect(snapshot(db)).toEqual(before);
  });

  it("não retorna uma reserva que ainda dependa de commit externo", () => {
    const { lease, db } = open();
    lease.claim();
    const previous = snapshot(db);
    expect(
      db.transaction(() => {
        lease.reserveWrite(id, input);
      }),
    ).toThrow("CHAT_EFFECT_TRANSACTION");
    expect(snapshot(db)).toEqual(previous);
  });

  it("reverte descarte e histórico se a transação falha, inclusive após a escrita", () => {
    const { lease, db } = open();
    lease.claim();
    lease.reserveWrite(id, input);
    lease.record(id, receipt);
    const before = snapshot(db);
    const write = () => {
      db.exec("INSERT INTO state_meta VALUES('historico','ok')");
    };
    expect(() => {
      lease.commit(id, () => {
        write();
        throw new Error("quebrou");
      });
    }).toThrow("quebrou");
    expect(snapshot(db)).toEqual(before);
    db.exec(
      "CREATE TRIGGER fail BEFORE UPDATE OF intent_json ON chat_effects BEGIN SELECT RAISE(IGNORE); END",
    );
    expect(() => {
      lease.commit(id, write);
    }).toThrow(lost);
    expect(snapshot(db)).toEqual(before);
    expect(db.prepare("SELECT * FROM state_meta WHERE key='historico'").get()).toBeUndefined();
  });

  it("cancela o commit quando a posse muda durante o descarte", () => {
    const { lease, db } = open();
    lease.claim();
    lease.reserveWrite(id, input);
    const previous = snapshot(db);
    db.exec(
      "CREATE TRIGGER fail AFTER UPDATE OF intent_json ON chat_effects BEGIN UPDATE chat_effects SET holder='outro'; END",
    );
    expect(() => {
      lease.commit(id, () => {
        db.exec("INSERT INTO state_meta VALUES('historico','ok')");
      });
    }).toThrow(lost);
    expect(snapshot(db)).toEqual(previous);
    expect(db.prepare("SELECT * FROM state_meta WHERE key='historico'").get()).toBeUndefined();
  });

  it.each(["IGNORE", "ABORT, OLD.intent_json"])(
    "não revela nem recupera pedido vencido após falha no descarte (%s)",
    (rejection) => {
      const { lease, db } = open();
      lease.claim();
      lease.reserveWrite(id, input);
      lease.record(id, receipt);
      const previous = snapshot(db);
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + ttl);
      db.exec(
        `CREATE TRIGGER fail BEFORE UPDATE OF intent_json ON chat_effects BEGIN SELECT RAISE(${rejection}); END`,
      );
      expect(() => lease.readIntent(id)).toThrow(/^CHAT_EFFECT_[A-Z_]+$/u);
      expect(snapshot(db)).toEqual(previous);
      db.exec("DROP TRIGGER fail");
      expect(lease.readIntent(id)).toEqual({ status: "expired" });
    },
  );

  it("valida limites em bytes e recusa dados extras sem ecoar o conteúdo", () => {
    const { lease, db } = open();
    lease.claim();
    const before = snapshot(db);
    const file = join(home, "privado");
    writeFileSync(file, "conteúdo");
    for (const change of [
      { request: " " },
      { request: "\u0000" },
      { request: "\ud800" },
      { request: "á".repeat(8193) },
      { cwd: "privado" },
      { cwd: file },
      { cwd: join(home, "inexistente") },
      { cwd: "/" + "x".repeat(4096) },
      { contractDigest: "privado" },
      { contractDigest: undefined },
      { obligations: [] },
      { obligations: ["read_file"] },
      { obligations: ["write_file", "write_file"] },
      { obligations: ["write_file", "teste"] },
      { prompt: "privado" },
    ]) {
      const value = { ...input, ...change } as unknown as ChatWriteRequest;
      expect(() => {
        lease.reserveWrite(id, value);
      }).toThrow(invalid);
      expect(snapshot(db)).toEqual(before);
    }
    const boundary = "á".repeat(8192);
    lease.reserveWrite(id, { ...input, request: boundary });
    expect(lease.readIntent(id)).toMatchObject({ intent: { request: boundary } });
  });

  it("rejeita versão, escopo, prazo, obrigações e registros adulterados sem expor o pedido", () => {
    const { lease, db } = open();
    lease.claim();
    lease.reserveWrite(id, input);
    const raw = db.prepare("SELECT intent_json FROM chat_effects").pluck().get() as string;
    const intent = JSON.parse(raw) as Record<string, unknown>;
    for (const value of [
      '{"privado":',
      "x".repeat(128 * 1024 + 1),
      raw.replace('"version":1', '"version":1.0'),
      raw.replace('"version":1', '"version":7,"version":1'),
      ...[
        { version: 2 },
        { pending: "outro" },
        { sessionId: "outra" },
        { createdAtMs: Date.now() + ttl },
        { root: "privado" },
        { rootIdentity: null },
        { obligations: ["write_file", "terminal"] },
        { request: null },
        { secret: "privado" },
      ].map((change) => JSON.stringify({ ...intent, ...change })),
    ]) {
      db.prepare("UPDATE chat_effects SET intent_json=?").run(value);
      expect(() => lease.readIntent(id)).toThrow(invalid);
      expect(snapshot(db)).toMatchObject({ pending: id, receipt: null });
    }
    lease.release(false, id);
    open().lease.acknowledge(id);
    expect(snapshot(db)).toBeUndefined();
  });
});

// Separate OS processes and SQLite connections. Each contender holds its
// acquisition until the parent has heard from *both*, even on a slow host.
const subprocess = `
import { ChatEffects } from "./src/state/chat-effects.ts";
import { openStateForEnvironment } from "./src/state/index.ts";
const [home, mode] = process.argv.slice(1);
const {database: db} = openStateForEnvironment({ LOHRA_HOME: home });
const lease = new ChatEffects(db, "local");
process.on("message", () => {
  try {
    const row = lease.claim();
    if (mode === "contender") {
      const state = lease.readIntent("pendencia");
      process.send({row, state});
      return;
    }
    lease.reserveWrite("pendencia", {
      cwd: home, request: "pedido privado", contractDigest: null, obligations: ["write_file"],
    });
    if (mode !== "reserve") lease.record("pendencia", '{"target":"entrega"}');
    if (mode === "commit") {
      lease.commit("pendencia", () => {
        db.exec("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('local', 'user', 'pedido privado', 1)");
      });
    }
    process.send("owned");
  } catch (error) {
    process.send({error: error.message});
  }
});
process.send("ready");
`;

function child(mode: string) {
  const processUnderTest = spawn(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", subprocess, home, mode],
    { stdio: ["ignore", "ignore", "inherit", "ipc"], timeout: 15000 },
  );
  const exited = once(processUnderTest, "exit");
  function message(child: ChildProcess): Promise<unknown> {
    return Promise.race([
      once(child, "message").then(([data]): unknown => data),
      exited.then(() => {
        throw new Error("child exited before reporting");
      }),
    ]);
  }
  return {
    ready: message(processUnderTest),
    run() {
      const result = message(processUnderTest);
      processUnderTest.send("go");
      return result;
    },
    async kill() {
      processUnderTest.kill("SIGKILL");
      expect(await exited).toEqual([null, "SIGKILL"]);
    },
  };
}

it.each(["reserve", "record", "commit"])(
  "só um processo adota após SIGKILL na fase %s",
  async (phase) => {
    const owner = child(phase);
    try {
      expect(await owner.ready).toBe("ready");
      expect(await owner.run()).toBe("owned");
      expect(() => open().lease.claim()).toThrow("CHAT_SESSION_BUSY");
      expect(() => {
        open().lease.acknowledge(id);
      }).toThrow("CHAT_SESSION_BUSY");
      doctor(true);
    } finally {
      await owner.kill();
    }
    doctor(false);
    const { db, lease } = open();
    const previous = snapshot(db);
    const row = { pending: id, receipt: phase === "reserve" ? null : receipt };
    const contenders = [child("contender"), child("contender")];
    try {
      expect(await Promise.all(contenders.map((c) => c.ready))).toEqual(["ready", "ready"]);
      const results = await Promise.all(contenders.map((c) => c.run()));
      expect(results).toContainEqual({ error: "CHAT_SESSION_BUSY" });
      expect(results).toContainEqual({
        row,
        state:
          phase === "commit"
            ? { status: "committed" }
            : (expect.objectContaining({
                status: "pending",
                intent: expect.objectContaining({
                  pending: id,
                  request: "pedido privado",
                }) as unknown,
              }) as unknown),
      });
      expect(snapshot(db)).toMatchObject(row);
    } finally {
      await Promise.all(contenders.map((c) => c.kill()));
    }
    expect(lease.claim()).toEqual(row);
    expect(lease.readIntent(id).status).toBe(phase === "commit" ? "committed" : "pending");
    const current = snapshot(db) as Record<string, unknown>;
    expect(previous).toEqual({
      ...current,
      holder: expect.any(String) as unknown,
      pid: expect.any(BigInt) as unknown,
    });
    if (phase === "commit")
      expect(JSON.stringify(current, ["intent_json"])).not.toContain("privado");
    expect(db.prepare("SELECT content FROM messages").pluck().all()).toEqual(
      phase === "commit" ? ["pedido privado"] : [],
    );
  },
  30000,
);
