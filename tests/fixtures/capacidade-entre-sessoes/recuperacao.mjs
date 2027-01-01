// Coordenador e executor descartáveis. O segundo sobrevive ao primeiro.
// O recibo viaja por canal privado e só aparece no disco após o último efeito.
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as pause } from "node:timers/promises";

const [home, mode] = process.argv.slice(2);
const file = (name) => join(home, name);
const mark = (event) => appendFileSync(file("events"), event + "\n");

async function barrier(name) {
  for (let step = 0; step < 1000; step++) {
    if (existsSync(file(name))) return;
    await pause(10);
  }
  throw new Error("barreira ausente");
}

if (mode === "executor") {
  const input = [];
  for await (const chunk of process.stdin) input.push(chunk);
  const receipt = JSON.parse(Buffer.concat(input).toString());
  mark("external-start");
  writeFileSync(file("ready"), String(process.pid), { flag: "wx" });
  await barrier("finish");
  mark("external-end");
  writeFileSync(file("partial"), JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
  renameSync(file("partial"), file("receipt"));
} else {
  const { openStateForEnvironment } = await import("../../../src/state/connection.ts");
  const { CapacityRepository } = await import("../../../src/state/capacity-repository.ts");
  const conn = openStateForEnvironment({ LOHRA_HOME: home });
  const now = () => Number(readFileSync(file("clock"), "utf8"));
  const repo = new CapacityRepository(conn.database, 1, { now, ttlMs: 40 });
  process.on("disconnect", () => process.exit(0));
  if (mode === "observer") {
    const [ref] = repo.recovery();
    process.on("message", async (receipt) => {
      await barrier("race");
      process.send(repo.recover(ref, receipt));
    });
    process.send("ready");
  } else {
    const scope = mode === "external" ? "external" : "process";
    const t = repo.enqueue({ id: "a", origin: "A", kind: "tool" }, scope);
    if (mode !== "queued" && !repo.reserve(t)) throw new Error("reserva recusada");
    if (mode === "process" || mode === "external") {
      const receipt = repo.begin(t);
      if (!receipt) throw new Error("início recusado");
      if (mode === "process") mark("process-start");
      else {
        const worker = spawn(process.execPath, [process.argv[1], home, "executor"], {
          detached: true,
          stdio: ["pipe", "ignore", "ignore"],
        });
        worker.stdin.end(JSON.stringify(receipt));
        worker.unref();
        await barrier("ready");
      }
    }
    process.on("message", (op) => {
      if (op === "complete") mark("process-end");
      process.send(repo[op](t));
    });
    process.send(t);
  }
}
