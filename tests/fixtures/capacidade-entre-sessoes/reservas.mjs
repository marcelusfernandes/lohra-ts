// Processo descartável. Cada início autorizado abre um intervalo observável
// fora do SQLite. O pai controla tanto a barreira quanto o fim do trabalho.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as pause } from "node:timers/promises";
import { openStateForEnvironment } from "../../../src/state/connection.ts";
import { CapacityRepository } from "../../../src/state/capacity-repository.ts";

const [home, limit] = process.argv.slice(2);
const connection = openStateForEnvironment({ LOHRA_HOME: home });
const repo = new CapacityRepository(connection.database, Number(limit), {
  priorityOrigins: () => ["P"],
  now: () => 1000,
});
const tickets = new Map();
function record(event, id) {
  const at = process.hrtime.bigint().toString();
  writeFileSync(join(home, event + id), JSON.stringify([process.pid, at]), { flag: "wx" });
}

process.on("disconnect", () => process.exit(0));
process.on("message", async ({ op, id, origin, barrier }) => {
  try {
    if (barrier) {
      process.send("ready");
      const deadline = Date.now() + 5000;
      while (!existsSync(join(home, barrier))) {
        if (Date.now() > deadline) throw new Error("barreira ausente");
        await pause(2);
      }
    }
    const ticket = tickets.get(id);
    if (op === "put") {
      tickets.set(id, repo.enqueue({ id, origin, kind: "tool" }));
      process.send(true);
    } else if (op === "end") {
      record("end", id);
      process.send(repo.complete(ticket));
    } else if (op === "cancel") {
      process.send(repo.cancel(ticket));
    } else if (op === "crash") {
      connection.database.function("interromper", () => {
        record("crash", id);
        process.exit(79);
      });
      connection.database.exec(`CREATE TEMP TRIGGER queda AFTER UPDATE ON capacity_operations
        WHEN NEW.phase = 'reserved' BEGIN SELECT interromper(); END`);
      repo.reserve(ticket);
      process.exit(80);
    } else if (op === "try") {
      const started = repo.reserve(ticket) && repo.start(ticket);
      if (started) record("start", id);
      process.send(started);
    } else {
      throw new Error("comando desconhecido");
    }
  } catch (error) {
    process.send(String(error));
  }
});
process.send("ready");
