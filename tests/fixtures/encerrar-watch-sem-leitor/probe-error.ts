import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";

const [, , , , platform, code, destination] = process.argv;
if (platform !== "darwin" && platform !== "linux") throw new Error("plataforma da prova inválida");
if (code !== "EPIPE" && code !== "EIO") throw new Error("erro da prova inválido");

os.platform = () => platform;
if (destination === "datagram") {
  // O Node representa stdout ligado a um socket de datagrama como Writable.
  // O arquivo reproduz esse lado da distinção sem precisar criar datagramas.
  fs.fstatSync = new Proxy(fs.fstatSync, {
    apply(target, receiver: unknown, args: unknown[]) {
      const stats = Reflect.apply(target, receiver, args) as fs.Stats;
      if (args[0] === process.stdout.fd) return Object.assign(stats, { isSocket: () => true });
      return stats;
    },
  });
}
let probes = 0;
fs.writeSync = new Proxy(fs.writeSync, {
  apply(target, receiver: unknown, args: unknown[]) {
    if (args[0] === process.stdout.fd && Buffer.isBuffer(args[1]) && args[1].length === 0) {
      if (destination !== undefined || ++probes >= 2) {
        throw Object.assign(new Error("falha da sonda simulada"), { code });
      }
      return 0;
    }
    return Reflect.apply(target, receiver, args) as number;
  },
});
syncBuiltinESMExports();
