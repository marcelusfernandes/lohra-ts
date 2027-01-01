import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { openStateDatabase } from "../src/state/connection.js";
import { readProfileActivity } from "../src/watch/reader.js";

// Troca de geração determinística no intervalo entre a inspeção e o SQLite.
const afterHeader = vi.hoisted(() => vi.fn<() => void>());
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number) {
      const count = fs.readSync(fd, buffer, offset, length, position);
      if (length === 32 && position === 0) afterHeader();
      return count;
    },
  };
});

let home: string;
let path: string;
let main: Buffer;
let wal: Buffer;

function read() {
  return readProfileActivity({ environment: { LOHRA_HOME: home } });
}

function refused(reason: string, attempt = read) {
  const bytes = () => ["", "-wal", "-shm"].map((suffix) => readFileSync(path + suffix));
  const before = bytes();
  expect(attempt).toThrow("activity: " + reason);
  for (const [index, file] of bytes().entries()) expect(before[index]?.equals(file)).toBe(true);
}

describe("cobertura física durante checkpoint parcial (#1320)", () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "lohra-wal-"));
    path = join(home, "state.db");
    openStateDatabase(path, { environment: {} }).database.close();
    // O processo sai com o leitor antigo ainda aberto. Assim podemos
    // alterar cópias estáveis, sem concorrer com locks de uma conexão viva.
    const result = spawnSync(
      process.execPath,
      [
        "--eval",
        `
        const SQL = require("better-sqlite3");
        const path = process.argv[1];
        const db = new SQL(path);
        db.pragma("wal_autocheckpoint=0");
        db.pragma("wal_checkpoint(TRUNCATE)");
        db.exec("INSERT INTO state_meta(key,value) VALUES('probe','1'||hex(zeroblob(65536)))");
        const slow = new SQL(path, {readonly:true});
        slow.exec("BEGIN");
        slow.prepare("SELECT value FROM state_meta WHERE key='probe'").get();
        db.exec("UPDATE state_meta SET value='2'||hex(randomblob(65536)) WHERE key='probe'");
        const [ck] = db.pragma("wal_checkpoint(PASSIVE)");
        if (ck.checkpointed > 0 && ck.checkpointed < ck.log) process.exit(17);
      `,
        path,
      ],
      { encoding: "utf8", timeout: 5000 },
    );
    expect(result.status, result.stderr).toBe(17);
    main = readFileSync(path);
    wal = readFileSync(path + "-wal");
    expect(main.length).toBeLessThan(main.readUInt32BE(28) * wal.readUInt32BE(8));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("aceita a queda com commit válido e cauda incompleta e recusa a perda dos auxiliares", () => {
    appendFileSync(path + "-wal", Buffer.alloc(13));
    expect(read()).toMatchObject({ position: 0 });
    expect(read()).toMatchObject({ position: 0 });
    unlinkSync(path + "-wal");
    unlinkSync(path + "-shm");
    expect(read).toThrow("activity: format");
  });

  it.each([0, 1])("recusa corrupção no prefixo já lido mesmo com %i byte adicional", (extra) => {
    expect(read()).toMatchObject({ position: 0 });
    const damaged = Buffer.from(wal);
    const offset = 32 + 24 + 256;
    damaged.writeUInt8(damaged.readUInt8(offset) ^ 1, offset);
    writeFileSync(path + "-wal", Buffer.concat([damaged, Buffer.alloc(extra)]));
    refused("format");
  });

  it("recusa frames residuais ou incompletos e commit ausente", () => {
    const frameSize = wal.readUInt32BE(8) + 24;
    let commit = 32;
    while (commit + frameSize <= wal.length && wal.readUInt32BE(commit + 4) === 0)
      commit += frameSize;
    expect(commit + frameSize).toBeLessThan(wal.length);
    for (const changed of [
      Buffer.alloc(0),
      wal.subarray(0, commit),
      wal.subarray(0, commit + frameSize - 1),
    ]) {
      writeFileSync(path + "-wal", changed);
      refused("format");
    }
    for (const offset of [24, 32 + 8, commit + 12, commit + 16]) {
      const changed = Buffer.from(wal);
      changed.writeUInt8(changed.readUInt8(offset) ^ 1, offset);
      writeFileSync(path + "-wal", changed);
      refused("format");
    }
  });

  it("interrompe a verificação ao esgotar o prazo e permite nova tentativa", () => {
    const timer = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(501);
    try {
      refused("busy");
    } finally {
      timer.mockRestore();
    }
    expect(read()).toMatchObject({ position: 0 });
  });

  it("limita a verificação antes de alocar pela contagem declarada no arquivo", () => {
    main.writeUInt32BE(0xfffffffe, 28);
    writeFileSync(path, main);
    refused("unsupported");
  });
});

describe("cabeçalho de WAL com arquivo principal completo (#1320)", () => {
  let cursor: string;
  let shm: Buffer;
  const resume = () =>
    readProfileActivity({ environment: { LOHRA_HOME: home }, cursor, now: () => 1010 });
  // Cabeçalho big-endian, sem frames, página de 4096 e outros salts.
  const other = Buffer.from(
    "377f0683002de218000010000000000012131415aabbccdd2817faec79acaf82",
    "hex",
  );

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "lohra-wal-completo-"));
    path = join(home, "state.db");
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        `
        import { writeFileSync } from "node:fs";
        import { openStateDatabase } from "./src/state/connection.ts";
        import { ActivityId, projectActivity } from "./src/watch/activity.ts";
        import { ActivityStore } from "./src/watch/store.ts";
        import { readProfileActivity } from "./src/watch/reader.ts";
        const db = openStateDatabase(process.argv[1],{environment:{}}).database;
        db.pragma("wal_autocheckpoint=0");
        const profile = new ActivityId("profile");
        const store = new ActivityStore(db, {profile, now:()=>1000});
        const action = {profile, origin:new ActivityId("origin"), session:new ActivityId("session"),
          turn:new ActivityId("turn"),task:new ActivityId("task"),agent:new ActivityId("agent"),
          attemptId:new ActivityId("attempt"),call:new ActivityId("call"),
          relation:"root",subject:"tool",tool:"mcp",occurredAtMs:1000};
        store.append([projectActivity({...action,seq:0,phase:"started"})]);
        db.pragma("wal_checkpoint(TRUNCATE)");
        const options = {environment:{LOHRA_HOME:process.argv[2]},now:()=>1000};
        const first = readProfileActivity(options);
        if(first.position!==1 || first.state[0].status!=="open") throw new Error("início");
        store.append([projectActivity({...action,seq:1,phase:"completed"})]);
        const end = readProfileActivity({...options,cursor:first.cursor});
        if(end.position!==2 || end.state[0].status!=="ended") throw new Error("término");
        writeFileSync(1,first.cursor);
        process.exit(17);
      `,
        path,
        home,
      ],
      { encoding: "utf8", timeout: 8000 },
    );
    expect(result.status, result.stderr).toBe(17);
    cursor = result.stdout;
    main = readFileSync(path);
    wal = readFileSync(path + "-wal");
    shm = readFileSync(path + "-shm");
    expect(wal.length).toBeGreaterThan(32);
    expect(main.length).toBe(main.readUInt32BE(28) * wal.readUInt32BE(8));
  }, 15_000);

  beforeEach(() => {
    afterHeader.mockReset();
    writeFileSync(path + "-wal", wal);
    writeFileSync(path + "-shm", shm);
  });

  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("retoma o término gravado apenas no WAL após queda e cauda incompleta", () => {
    appendFileSync(path + "-wal", Buffer.alloc(9));
    expect(resume()).toMatchObject({
      position: 2,
      gap: false,
      state: [{ status: "ended" }],
      events: [{ seq: 1, phase: "completed" }],
    });
  });

  it.each([24, 28, 16, 20, 12, 3, 8, 4, 0])(
    "recusa a inversão de um bit no byte %i sem devolver a ação aberta",
    (index) => {
      const changed = Buffer.from(wal);
      changed.writeUInt8(changed.readUInt8(index) ^ 1, index);
      writeFileSync(path + "-wal", changed);
      refused("format", resume);
    },
  );

  it("aceita o cabeçalho big-endian válido sem frames", () => {
    writeFileSync(path + "-wal", other);
    expect(resume()).toMatchObject({ position: 1, events: [] });
  });

  it("descarta a leitura se o WAL muda para outra geração válida no mesmo inode", () => {
    afterHeader.mockImplementationOnce(() => {
      writeFileSync(path + "-wal", other);
    });
    expect(resume).toThrow("activity: busy");
    expect(readFileSync(path + "-shm").equals(shm)).toBe(true);
  });

  it("distingue uma troca durante a inspeção de um cabeçalho inválido estável", () => {
    const changed = Buffer.from(wal);
    changed.writeUInt8(changed.readUInt8(24) ^ 1, 24);
    writeFileSync(path + "-wal", changed);
    afterHeader.mockImplementationOnce(() => {
      writeFileSync(path + "-wal", wal);
    });
    expect(resume).toThrow("activity: busy");
    expect(resume()).toMatchObject({ position: 2, state: [{ status: "ended" }] });
  });
});
