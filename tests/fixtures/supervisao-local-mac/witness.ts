import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";
import timers from "node:timers/promises";
import Database from "better-sqlite3";

import { ChatEffects } from "../../../src/state/chat-effects.js";
import { witnessMarker, type TestPhase } from "./witness-marker.js";

const {
  LOHRA_TEST_TARGET: target,
  LOHRA_TEST_WRITES: writes,
  LOHRA_TEST_PARENT: parent,
  LOHRA_TEST_CLI: entry,
  LOHRA_TEST_ROOT: root,
  LOHRA_TEST_WAIT_MS: wait,
  LOHRA_TEST_HOLD_PHASE: holdAt,
  LOHRA_TEST_PROFILE_DB: profileDb,
} = process.env;
if (!root || !target || !writes || process.argv[1] !== entry || process.ppid !== Number(parent))
  throw new Error("incorrect test process");

const write = fs.writeFileSync;
fs.writeFileSync = (path, data, options) => {
  write(path, data, options);
  if (!fs.existsSync(target)) return;
  const destination = fs.statSync(target, { bigint: true });
  const fd = typeof path === "number" ? fs.fstatSync(path, { bigint: true }) : null;
  if (
    fd
      ? fd.dev === destination.dev && fd.ino === destination.ino
      : typeof path === "string" && resolve(path) === target
  )
    fs.appendFileSync(writes, "x");
};
function observe(phase: TestPhase) {
  if (!root) throw new Error("missing witness directory");
  write(witnessMarker(root, phase, process.pid), String(Date.now()));
  if (holdAt === phase) process.kill(process.pid, "SIGSTOP");
}

const waitMs = Number(wait ?? 0);
if (waitMs > 0) {
  const schedule = timers.setTimeout;
  timers.setTimeout = <T = void>(
    delay?: number,
    value?: T,
    options?: Parameters<typeof schedule>[2],
  ) => {
    const timer = schedule(delay, value, options);
    if (delay === waitMs && options?.signal) observe("idle_wait");
    return timer;
  };
}

if (holdAt === "ready_transaction" || holdAt === "idle_wait") {
  const transaction: unknown = Reflect.getOwnPropertyDescriptor(
    Database.prototype,
    "transaction",
  )?.value;
  if (typeof transaction !== "function") throw new Error("missing transaction witness target");
  let outer = 0;
  Object.defineProperty(Database.prototype, "transaction", {
    value(this: Database.Database, operation: (...args: unknown[]) => unknown) {
      // After reserving, ready() opens the next writer transaction on this
      // connection. Its callback runs only after SQLite acquires the lock.
      const step = this.name === profileDb && !this.inTransaction ? ++outer : 0;
      if (holdAt === "idle_wait" && step === 3) observe("completion_entry");
      const ready = holdAt === "ready_transaction" && step === 2;
      const wrapped = ready
        ? (...args: unknown[]) => {
            observe("ready_transaction");
            return operation(...args);
          }
        : operation;
      const result: unknown = Reflect.apply(transaction, this, [wrapped]);
      return result;
    },
  });
}

syncBuiltinESMExports();

if (process.env.LOHRA_TEST_AFTER_RECEIPT === "1") {
  const observed: unknown = Reflect.getOwnPropertyDescriptor(
    ChatEffects.prototype,
    "record",
  )?.value;
  if (typeof observed !== "function") throw new Error("missing receipt witness target");
  const record = observed as ChatEffects["record"];
  ChatEffects.prototype.record = function (this: ChatEffects, ...args) {
    record.apply(this, args);
    process.kill(process.pid, "SIGKILL");
  };
}
