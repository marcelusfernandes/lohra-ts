import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { ClientPool } from "../../../src/agent/client-pool.js";
import { ChatCompletionsClient } from "../../../src/transports/index.js";
import { runChat } from "../../../src/commands/chat.js";
import { runDashboard } from "../../../src/commands/dashboard.js";
import { ChatCompletionsModel } from "../../../src/conversation/index.js";
import { defaultSessionFactory, MCPManager } from "../../../src/mcp/index.js";
import { OpenAIImagesAdapter } from "../../../src/media/index.js";
import { OrchestrationCore } from "../../../src/orchestration/core.js";
import { ChatEffects } from "../../../src/state/chat-effects.js";
import * as state from "../../../src/state/connection.js";
import { WorkflowService } from "../../../src/workflow/service.js";

const roots: string[] = [];
export const connections: state.StateConnection[] = [];

export function cleanup() {
  vi.restoreAllMocks();
  for (const connection of connections.splice(0)) {
    if (connection.database.open) connection.database.close();
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

export function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

export const reply = {
  finishReason: "stop",
  content: "fim",
  reasoning: null,
  providerData: null,
  toolCalls: [],
  usage: null,
} as const;

// Guardamos os métodos antes de instalar os espiões e os chamamos
// com a instância real do comando, inclusive nas simulações de falha.
export function original<T, K extends keyof T>(prototype: T, name: K): T[K] {
  return prototype[name];
}

export function fixture(...failures: string[]) {
  const home = mkdtempSync(join(tmpdir(), "lohra-encerrar-"));
  roots.push(home);
  writeFileSync(
    join(home, "mcp.json"),
    JSON.stringify({ mcpServers: { local: { command: "fixture" } } }),
  );
  const steps: string[] = [];
  const causes = failures.map((name) => new Error("privado-" + name));
  const step = (name: string) => {
    steps.push(name);
    const index = failures.indexOf(name);
    const cause = causes[index];
    if (cause) throw cause;
  };
  const complete = vi.spyOn(ChatCompletionsModel.prototype, "complete").mockResolvedValue(reply);
  const callTool = vi.fn();
  const closeSession = vi.fn().mockResolvedValue(undefined);
  vi.spyOn(defaultSessionFactory, "current").mockResolvedValue({
    listTools: () => Promise.resolve([{ name: "efeito" }]),
    callTool,
    close: closeSession,
  });
  const open = state.openStateForEnvironment;
  vi.spyOn(state, "openStateForEnvironment").mockImplementation((...args) => {
    const connection = open(...args);
    connections.push(connection);
    return {
      ...connection,
      close() {
        connection.close();
        step("db");
      },
    };
  });
  const clients = vi.spyOn(ChatCompletionsClient.prototype, "close");
  const pool = original(ClientPool.prototype, "close");
  vi.spyOn(ClientPool.prototype, "close").mockImplementation(async function (this: ClientPool) {
    await pool.call(this);
    step("pool");
  });
  const core = original(OrchestrationCore.prototype, "shutdown");
  const drain = vi
    .spyOn(OrchestrationCore.prototype, "shutdown")
    .mockImplementation(async function (this: OrchestrationCore, path) {
      await core.call(this, path);
      step("core");
    });
  const mcp = original(MCPManager.prototype, "shutdown");
  const stopMcp = vi.spyOn(MCPManager.prototype, "shutdown").mockImplementation(async function (
    this: MCPManager,
  ) {
    await mcp.call(this);
    step("mcp");
  });
  const vision = original(ChatCompletionsModel.prototype, "close");
  vi.spyOn(ChatCompletionsModel.prototype, "close").mockImplementation(async function (
    this: ChatCompletionsModel,
  ) {
    await vision.call(this);
    step("vision");
  });
  vi.spyOn(OpenAIImagesAdapter.prototype, "close").mockImplementation(() => {
    step("image");
  });
  const service = original(WorkflowService.prototype, "shutdown");
  const workflow = vi
    .spyOn(WorkflowService.prototype, "shutdown")
    .mockImplementation(async function (this: WorkflowService, reason) {
      await service.call(this, reason);
      // A escrita final ainda tem acesso ao banco do comando.
      const connection = connections[0];
      if (!connection) throw new Error("sem banco");
      connection.database.exec("CREATE TEMP TABLE encerramento (id INTEGER)");
      step("workflow");
    });
  const release = original(ChatEffects.prototype, "release");
  const relinquish = vi.spyOn(ChatEffects.prototype, "release").mockImplementation(function (
    this: ChatEffects,
    ...args
  ) {
    release.apply(this, args);
    step("release");
  });
  const options = {
    home,
    environment: { LOHRA_HOME: home, HOME: home, PATH: process.env.PATH ?? "" },
    cwd: home,
    codexHome: join(home, ".codex"),
    input: "privado-pedido",
    flags: new Map<string, string | true>([
      ["--provider", "ollama"],
      ["--model", "local"],
      ["--json", true],
      ["--insecure", true],
    ]),
    port: 0,
    stderr: vi.fn<(text: string) => void>(),
    registerShutdownTrigger: (stop: () => void) => {
      stop();
      return () => {
        step("dispose");
      };
    },
  };
  const run = async (command: "chat" | "dashboard") =>
    command === "chat"
      ? (
          await runChat({
            ...options,
            registerShutdownTrigger: () => () => {
              step("dispose");
            },
          })
        ).code
      : runDashboard(options);
  return {
    steps,
    causes,
    drain,
    run,
    options,
    complete,
    callTool,
    closeSession,
    stopMcp,
    clients,
    workflow,
    relinquish,
  };
}
