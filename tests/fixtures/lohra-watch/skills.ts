import { fork, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { onTestFinished } from "vitest";

import type { ActivityPage } from "../../../src/watch/reader.js";
import type { ModelRequest } from "./modelo.js";

const cli = join(process.cwd(), "src/cli.ts");
const reader = join(process.cwd(), "tests/fixtures/lohra-watch/leitor.ts");
const tsx = import.meta.resolve("tsx");

function track(child: ChildProcess) {
  const closed = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
  onTestFinished(async () => {
    child.kill("SIGKILL");
    await closed;
  });
  return closed;
}

export async function until<T>(read: () => T | Promise<T>, done: (value: T) => boolean) {
  const deadline = Date.now() + 5_000;
  do {
    const value = await read();
    if (done(value)) return value;
    await pause(25);
  } while (Date.now() < deadline);
  throw new Error("prazo para atividade ou pedido do provedor controlado");
}

export async function skillsProvider() {
  const requests: ModelRequest[] = [];
  const server = createServer((incoming, response) => {
    let raw = "";
    incoming.setEncoding("utf8");
    incoming.on("data", (chunk: string) => (raw += chunk));
    incoming.on("end", () => requests.push({ at: Date.now(), raw, response }));
  });
  onTestFinished(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("sem provedor local");
  const url = `http://127.0.0.1:${String(address.port)}/v1`;
  return {
    requests,
    async next(index: number) {
      const request = await until(() => requests[index], Boolean);
      if (!request) throw new Error("sem pedido controlado");
      return request;
    },
    async chat(home: string, cwd: string, input: string, session?: string) {
      const resume = session === undefined ? [] : ["--session", session];
      const child = spawn(
        process.execPath,
        ["--import", tsx, cli, "chat", "--json", "--provider", "openrouter", ...resume, input],
        {
          cwd,
          env: {
            PATH: process.env.PATH,
            LOHRA_HOME: home,
            LOHRA_PROVIDER_BASE_URL: url,
            OPENROUTER_API_KEY: "WATCH_PRIVADO_CREDENCIAL_1388",
          },
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (data: string) => (stdout += data));
      child.stderr.setEncoding("utf8").on("data", (data: string) => (stderr += data));
      const [code, signal] = await track(child);
      return { code, signal, stdout, stderr };
    },
  };
}

export function skillsReader(home: string) {
  const child = fork(reader, [], { execArgv: ["--import", tsx] });
  void track(child);
  return async () => {
    const reply = once(child, "message", { signal: AbortSignal.timeout(5_000) });
    child.send({ environment: { LOHRA_HOME: home } });
    const [result] = (await reply) as [{ page?: ActivityPage | null; error?: string }];
    if (result.error === "activity: busy") return null;
    if (result.error || result.page === undefined)
      throw new Error(result.error ?? "leitor de atividade sem resposta");
    return result.page;
  };
}
