import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";

import { ChatEffects } from "../../../src/state/chat-effects.js";

const {
  LOHRA_TEST_TARGET: target,
  LOHRA_TEST_WRITES: writes,
  LOHRA_TEST_PARENT: parent,
  LOHRA_TEST_CLI: entry,
} = process.env;
if (!target || !writes || process.argv[1] !== entry || process.ppid !== Number(parent))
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
