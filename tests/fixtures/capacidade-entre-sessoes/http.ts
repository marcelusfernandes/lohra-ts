import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ChatRecovery } from "../../../src/commands/chat-recovery.js";
import type { ChatCommandOptions } from "../../../src/commands/chat.js";
import { CapacityRepository } from "../../../src/state/capacity-repository.js";
import { openStateForEnvironment } from "../../../src/state/connection.js";

export function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

export async function loopback(handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("sem porta local");
  return {
    url: "http://127.0.0.1:" + String(address.port),
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

export function profile() {
  const root = mkdtempSync(join(tmpdir(), "lohra-capacidade-http-"));
  const options: ChatCommandOptions = {
    input: "teste local",
    flags: new Map(),
    environment: { HOME: root, LOHRA_HOME: root },
    home: root,
    codexHome: join(root, "codex"),
    cwd: root,
  };
  const connection = openStateForEnvironment(options.environment);
  const repo = new CapacityRepository(connection.database, 1);
  return {
    options,
    repo,
    connection,
    recovery: new ChatRecovery(options),
    context: {
      repo,
      origin: "sessao-local",
      canStart: () => true,
      wait: { attempts: 120, intervalMs: 5 },
    },
    phases() {
      return connection.database
        .prepare("SELECT phase FROM capacity_operations ORDER BY phase")
        .all()
        .map((row) => (row as { phase: string }).phase);
    },
    close() {
      connection.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
