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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openStateDatabase } from "../src/state/connection.js";
import { readProfileActivity } from "../src/watch/reader.js";

let home: string;
let path: string;
let main: Buffer;
let wal: Buffer;

function read() {
  return readProfileActivity({ environment: { LOHRA_HOME: home } });
}

function refused(reason: string) {
  const bytes = () => ["", "-wal", "-shm"].map((suffix) => readFileSync(path + suffix));
  const before = bytes();
  expect(read).toThrow("activity: " + reason);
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
