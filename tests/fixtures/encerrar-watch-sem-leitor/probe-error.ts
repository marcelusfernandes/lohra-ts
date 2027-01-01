import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";

const [, , , , platform, code] = process.argv;
if (platform !== "darwin" && platform !== "linux") throw new Error("plataforma da prova inválida");
if (code !== "EPIPE" && code !== "EIO") throw new Error("erro da prova inválido");

os.platform = () => platform;
let probes = 0;
fs.writeSync = new Proxy(fs.writeSync, {
  apply(target, receiver: unknown, args: unknown[]) {
    if (args[0] === process.stdout.fd && Buffer.isBuffer(args[1]) && args[1].length === 0) {
      if (++probes >= 2) throw Object.assign(new Error("falha da sonda simulada"), { code });
      return 0;
    }
    return Reflect.apply(target, receiver, args) as number;
  },
});
syncBuiltinESMExports();
