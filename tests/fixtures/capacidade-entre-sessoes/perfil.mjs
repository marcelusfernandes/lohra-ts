import process from "node:process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { openStateForEnvironment } from "../../../src/state/connection.ts";
import {
  openCapacityProducer,
  prepareCapacityChange,
  readCapacityProfile,
} from "../../../src/state/capacity-profile.ts";

const home = process.argv[2];
const { database } = openStateForEnvironment({ LOHRA_HOME: home });
let producer;
let change;
let ticket;

async function wait(name) {
  process.send("aguardando");
  for (let i = 0; i < 1000; i++) {
    if (existsSync(join(home, name))) return;
    await pause(5);
  }
  throw new Error("barreira ausente");
}

async function run({ op, expected, configured, priorities, root = "raiz", barrier }) {
  if (barrier) await wait(barrier);
  switch (op) {
    case "prepare":
      change = prepareCapacityChange(database, expected);
      return true;
    case "apply":
      change.apply(configured, priorities);
      return true;
    case "open":
      producer = openCapacityProducer(database, configured, root, { ttlMs: 1, now: () => 1 });
      return producer.origin;
    case "close":
      return producer.close();
    case "read":
      return readCapacityProfile(database);
    case "enqueue":
      ticket = producer.repo.enqueue({ id: "externa", kind: "tool", origin: producer.origin });
      return true;
    case "reserve":
      return producer.repo.reserve(ticket);
    case "start":
      return producer.repo.start(ticket);
    case "uncertain":
      return producer.repo.uncertain(ticket);
    case "cancel":
      return producer.repo.cancel(ticket);
    default:
      throw new Error("comando desconhecido");
  }
}

process.on("message", async (command) => {
  try {
    process.send(await run(command));
  } catch (error) {
    process.send(error.message);
  }
});
process.send("pronto");
