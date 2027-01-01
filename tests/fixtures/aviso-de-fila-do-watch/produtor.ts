import { once } from "node:events";
import { openStateForEnvironment } from "../../../src/state/connection.js";
import { openActivityHost } from "../../../src/watch/host-integration.js";

const connection = openStateForEnvironment(process.env);
const host = openActivityHost(connection, process.env);
if (!host) throw new Error("Escritor indisponível");
const counts: number[] = [];
const results = await Promise.all(
  Array.from({ length: Number(process.argv[2]) }, (_, index) =>
    host.run("sessão-" + String(index), () => {
      counts[index] = (counts[index] ?? 0) + 1;
      return Promise.resolve(index);
    }),
  ),
);
process.stdout.write(JSON.stringify({ counts, results }) + "\n");
// O teste mantém o produtor vivo enquanto verifica o aviso no monitor.
process.stdin.resume();
await once(process.stdin, "end");
await host.close();
connection.close();
