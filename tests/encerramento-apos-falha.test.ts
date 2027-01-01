import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { runCliOutcome } from "../src/cli.js";
import { ChatRecovery } from "../src/commands/chat-recovery.js";
import { runDashboard } from "../src/commands/dashboard.js";
import { ChatCompletionsModel, ConversationRuntime } from "../src/conversation/index.js";
import { defaultSessionFactory, MCPManager } from "../src/mcp/index.js";
import { OrchestrationCore } from "../src/orchestration/core.js";
import { GatewaySessionRegistry } from "../src/gateway/session-service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { CronStore } from "../src/cron/store.js";
import { isDue } from "../src/cron/schedule.js";
import { waitUntilBound } from "./helpers/wait-until-bound.js";

import {
  cleanup,
  connections,
  fixture,
  gate,
  original,
  reply,
} from "./fixtures/encerramento-apos-falha/recursos.js";
import * as triggers from "../src/cli/shutdown-trigger.js";

afterEach(cleanup);

async function rejection(task: Promise<unknown>): Promise<unknown> {
  try {
    await task;
  } catch (error) {
    return error;
  }
  throw new Error("o comando deveria falhar");
}

for (const command of ["chat", "dashboard"] as const) {
  describe(command, () => {
    it.each(["normal", "core", "mcp", "vision", "image", "workflow", "pool", "db"])(
      "encerra uma vez e preserva a causa (%s)",
      async (failure) => {
        const f = fixture(failure);
        const done = f.run(command);
        if (failure === "normal") expect(await done).toBe(0);
        else expect(await rejection(done)).toBe(f.causes[0]);
        const chat = command === "chat";
        expect(f.steps.slice().sort()).toEqual(
          [
            "core",
            "mcp",
            "pool",
            "vision",
            "image",
            "workflow",
            "db",
            ...(chat ? ["dispose", "release"] : []),
          ].sort(),
        );
        expect(f.steps.at(-1)).toBe("db");
        for (const dependency of ["mcp", "image", "vision", "pool"]) {
          expect(f.steps.indexOf(dependency)).toBeGreaterThan(f.steps.indexOf("core"));
        }
        expect(f.workflow.mock.calls[0]?.[0] ?? "operator").toBe(chat ? "operator" : "signal");
        expect(f.closeSession).toHaveBeenCalledOnce();
        expect(f.clients).toHaveBeenCalledTimes(chat ? 1 : 2);
        expect(f.complete).toHaveBeenCalledTimes(chat ? 1 : 0);
        expect(f.callTool).not.toHaveBeenCalled();
        expect(connections[0]?.database.open).toBe(false);
        if (chat) {
          expect(f.steps.slice(-2)).toEqual(["release", "db"]);
          expect(f.relinquish).toHaveBeenCalledWith(failure === "normal" || failure === "db", null);
        }
      },
    );

    it("aguarda o núcleo e preserva todas as falhas, inclusive síncronas", async () => {
      const f = fixture("core", "mcp", "image", "db");
      const gate1 = gate();
      const started = gate();
      const drain = f.drain.getMockImplementation();
      if (!drain) throw new Error("sem núcleo");
      f.drain.mockImplementationOnce(async function (this: OrchestrationCore, home) {
        started.open();
        await gate1.wait;
        await drain.call(this, home);
      });
      const done = rejection(f.run(command));
      await started.wait;
      await setImmediate();
      const during = f.steps.slice();
      gate1.open();
      const error = await done;
      expect(during.filter((s) => s !== "dispose")).toEqual([]);
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).cause).toBe(f.causes[0]);
      expect((error as AggregateError).errors).toEqual(f.causes);
      expect(f.workflow).toHaveBeenCalledOnce();
      expect(f.steps.at(-1)).toBe("db");
    });
  });
}

it("conserva a falha da operação antes da falha de limpeza no chat", async () => {
  const f = fixture("core", "release");
  const cause = new Error("privado-turno");
  vi.spyOn(ConversationRuntime.prototype, "runTurn").mockRejectedValueOnce(cause);
  const error = await rejection(f.run("chat"));
  expect(error).toBeInstanceOf(AggregateError);
  expect((error as AggregateError).cause).toBe(cause);
  expect((error as AggregateError).errors).toEqual([cause, ...f.causes]);
  expect(f.steps.at(-1)).toBe("db");
});

it.each([false, true])("não imprime causas privadas na CLI, várias falhas = %s", async (many) => {
  const f = fixture(...(many ? ["core", "image"] : ["core"]));
  const lines: string[] = [];
  const write = (line: string) => lines.push(line);
  const result = await runCliOutcome(
    ["chat", "--provider", "ollama", "--model", "local", "--json", f.options.input],
    {
      ...f.options,
      stdout: write,
      stderr: write,
    },
  );
  expect(result).toEqual({ code: 1, failed: true });
  expect(lines.join("")).toContain("core");
  if (many) expect(lines.join("")).toContain("image");
  expect(lines.join("")).not.toContain("privado-");
});

it.each([false, true])(
  "preserva o erro de bind e encerra como operador, falha extra = %s",
  async (extra) => {
    const f = fixture(...(extra ? ["workflow"] : []));
    const busy = createServer();
    busy.listen(0, "127.0.0.1");
    await once(busy, "listening");
    try {
      const address = busy.address();
      if (!address || typeof address === "string") throw new Error("sem porta");
      const done = runDashboard({ ...f.options, port: address.port });
      if (!extra) expect(await done).toBe(3);
      else {
        const error = (await rejection(done)) as AggregateError;
        expect(error.cause).toMatchObject({ code: "EADDRINUSE" });
        expect(error.errors).toEqual([error.cause, ...f.causes]);
      }
      expect(f.workflow).toHaveBeenCalledWith("operator");
      expect(f.steps.at(-1)).toBe("db");
      expect(f.complete).not.toHaveBeenCalled();
    } finally {
      busy.close();
    }
  },
);

async function submitted(f: ReturnType<typeof fixture>, ids: number[]) {
  const url = f.options.stderr.mock.calls
    .find(([line]) => line.startsWith("WebSocket:"))?.[0]
    .split(/\s+/u)[1];
  if (!url) throw new Error("sem WebSocket");
  const ws = new WebSocket(url);
  const [readyFrame] = (await once(ws, "message")) as [Buffer];
  expect(readyFrame.toString()).toContain("gateway.ready");
  ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session.create", params: {} }));
  const [data] = (await once(ws, "message")) as [Buffer];
  const { result } = JSON.parse(data.toString()) as { result: { session_id: string } };
  for (const id of ids)
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "prompt.submit",
        params: { session_id: result.session_id, text: "teste" },
      }),
    );
  return ws;
}

it.each(["normal", "sinal", "core", "duplo", "desconectado"])(
  "serializa as submissões e aguarda o turno de WS ao encerrar (%s)",
  async (scenario) => {
    const f = fixture(scenario);
    const started = gate();
    const finish = gate();
    let signal: AbortSignal | undefined;
    f.complete.mockImplementationOnce(async (request) => {
      signal = request.signal;
      started.open();
      await finish.wait;
      return reply;
    });
    const { ready, shutdown } = waitUntilBound(f.options);
    const done = runDashboard(f.options);
    await ready;
    const ws = await submitted(f, [2, 3]);
    try {
      await started.wait;
      if (scenario === "normal") {
        finish.open();
        await vi.waitFor(() => {
          expect(f.complete).toHaveBeenCalledTimes(2);
        });
      }
      if (scenario === "desconectado") {
        ws.close();
        await once(ws, "close");
      }
      shutdown();
      if (scenario === "duplo") shutdown();
      await setImmediate();
      const interrupted = signal?.aborted;
      const early = f.steps.slice();
      finish.open();
      if (scenario === "core") expect(await rejection(done)).toBe(f.causes[0]);
      else expect(await done).toBe(0);
      if (scenario !== "normal") {
        expect(interrupted).toBe(true);
        expect(early).toEqual([]);
        expect(f.complete).toHaveBeenCalledOnce();
      }
      expect(f.drain).toHaveBeenCalledOnce();
      expect(f.steps.at(-1)).toBe("db");
    } finally {
      finish.open();
      ws.terminate();
    }
  },
);

it("mantém recursos e posse enquanto uma operação admitida pelo chat ainda executa", async () => {
  const f = fixture("core");
  const pending = gate();
  const started = gate();
  const repo = original(ChatRecovery.prototype, "repository");
  let dispatch: ChatRecovery["dispatch"] | undefined;
  vi.spyOn(ChatRecovery.prototype, "repository").mockImplementation(function (
    this: ChatRecovery,
    sessions,
  ) {
    dispatch = this.dispatch.bind(this);
    return repo.call(this, sessions);
  });
  vi.spyOn(ConversationRuntime.prototype, "runTurn").mockImplementationOnce(async () => {
    if (!dispatch) throw new Error("guarda ausente");
    void dispatch("read_file", {}, async () => {
      started.open();
      await pending.wait;
      return "ok";
    });
    return Promise.reject(new Error("operação"));
  });
  const done = rejection(f.run("chat"));
  await started.wait;
  await setImmediate();
  const early = f.steps.slice();
  pending.open();
  const error = await done;
  expect(early.filter((s) => s !== "dispose")).toEqual([]);
  expect(error).toBeInstanceOf(AggregateError);
  expect(f.steps.slice(-2)).toEqual(["release", "db"]);
});

it("informa o prazo excedido sem revogar a posse nem fechar ferramentas de um consumidor ativo", async () => {
  const f = fixture();
  const pending = gate();
  const started = gate();
  f.drain.mockImplementationOnce(() => {
    started.open();
    return pending.wait;
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    let failure: unknown;
    const done = f.run("chat").catch((error: unknown) => {
      failure = error;
    });
    await started.wait;
    await vi.advanceTimersByTimeAsync(60_000);
    const early = f.steps.slice();
    const beforeRelease = failure;
    pending.open();
    await done;
    await setImmediate();
    expect(beforeRelease).toBeInstanceOf(Error);
    expect(String(beforeRelease)).toMatch(/deadline|timed out|prazo/u);
    expect(early.filter((s) => s !== "dispose")).toEqual([]);
    expect(f.steps.slice(-2)).toEqual(["release", "db"]);
    expect(f.relinquish).toHaveBeenCalledWith(false, null);
  } finally {
    pending.open();
    vi.useRealTimers();
  }
});

it.each(["prazo", "falha", "recusa"])(
  "chat --verify diferencia falha de encerramento de recusa tratada na CLI (%s)",
  async (mode) => {
    const f = fixture(...(mode === "falha" ? ["core"] : []));
    const contract = join(f.options.cwd, "contrato.json");
    writeFileSync(contract, JSON.stringify({ artifact: "entrega.json", sha256: "a".repeat(64) }));
    const started = gate();
    const pending = gate();
    const stdout = vi.fn<(text: string) => void>();
    if (mode === "prazo") {
      f.drain.mockImplementationOnce(() => {
        started.open();
        return pending.wait;
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    }
    try {
      const done = runCliOutcome(
        ["chat", "--provider", "ollama", "--model", "local", "--json", "--verify", contract, "fim"],
        { ...f.options, stdout },
      );
      if (mode === "prazo") {
        await started.wait;
        await vi.advanceTimersByTimeAsync(29_999);
        expect(stdout).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(f.relinquish).not.toHaveBeenCalled();
        expect(connections[0]?.database.open).toBe(true);
      }
      const outcome = await done;
      expect(stdout).toHaveBeenCalledOnce();
      const output = stdout.mock.calls.flat().join("");
      expect(JSON.parse(output)).toMatchObject({ completed: false, delivery_status: "failed" });
      const diagnostic = f.options.stderr.mock.calls.flat().join("");
      expect(diagnostic).not.toContain("privado-");
      expect(diagnostic.includes("shutdown failed")).toBe(mode !== "recusa");
      expect(diagnostic.includes("deadline")).toBe(mode === "prazo");
      expect(f.complete).toHaveBeenCalledOnce();
      expect(outcome).toEqual({ code: 1, failed: mode !== "recusa" });
    } finally {
      pending.open();
      vi.useRealTimers();
      await setImmediate();
    }
    expect(f.steps.slice(-2)).toEqual(["release", "db"]);
  },
);

it.each(["chat", "dashboard"] as const)(
  "limpa aquisições parciais quando a inicialização falha (%s)",
  async (command) => {
    const f = fixture("image");
    const error = new Error("configuração MCP");
    vi.mocked(defaultSessionFactory.current).mockRejectedValueOnce(error);
    const failure = (await rejection(f.run(command))) as AggregateError;
    expect(failure.cause).toBe(error);
    expect(failure.errors).toEqual([error, ...f.causes]);
    expect(f.drain).not.toHaveBeenCalled();
    expect(f.clients).toHaveBeenCalledOnce();
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.steps.at(-1)).toBe("db");
  },
);

it("inicia o fechamento dos outros clientes mesmo com o MCP pendente", async () => {
  const f = fixture("image");
  const entered = gate();
  const pending = gate();
  const close = f.stopMcp.getMockImplementation();
  if (!close) throw new Error("sem fechamento");
  f.stopMcp.mockImplementationOnce(async function (this: MCPManager) {
    entered.open();
    await pending.wait;
    await close.call(this);
  });
  const result = rejection(f.run("chat"));
  await entered.wait;
  await setImmediate();
  const during = f.steps.slice();
  pending.open();
  expect(await result).toBe(f.causes[0]);
  expect(during).toContain("image");
  expect(during).toContain("vision");
  expect(during).not.toContain("release");
  expect(f.steps.slice(-2)).toEqual(["release", "db"]);
});

it("identifica as etapas sem expor causas privadas da abertura do dashboard na CLI", async () => {
  const f = fixture("image");
  vi.mocked(defaultSessionFactory.current).mockRejectedValueOnce(new Error("privado-MCP"));
  const lines: string[] = [];
  const write = (line: string) => lines.push(line);
  const result = await runCliOutcome(
    ["dashboard", "--provider", "ollama", "--model", "local", "--insecure", "--port", "0"],
    {
      ...f.options,
      stdout: write,
      stderr: write,
    },
  );
  expect(result).toEqual({ code: 1, failed: true });
  expect(lines.join("")).toContain("operation");
  expect(lines.join("")).toContain("image");
  expect(lines.join("")).not.toContain("privado-");
  expect(f.steps.at(-1)).toBe("db");
});

function schedule(home: string, names: string[]) {
  const cron = new CronStore(home);
  for (const name of names)
    cron.add({ name, prompt: name, type: "once", value: Date.now() / 1000 - 10 });
  return cron;
}

it.each(["ws", "desconectado", "cron", "ws com erro", "cron com erro"])(
  "espera o efeito após a rejeição da chamada irmã e o fim do turno (%s)",
  async (source) => {
    const f = fixture();
    const first = gate();
    const release = gate();
    const ended = vi.spyOn(GatewaySessionRegistry.prototype, "endTurn");
    const call = { id: "a", name: "mcp_local_efeito", arguments: "{}", providerData: null };
    f.complete.mockResolvedValueOnce({
      ...reply,
      content: null,
      finishReason: "tool_calls",
      toolCalls: [call, { ...call, id: "b", name: "segunda", arguments: "{" }],
    });
    f.callTool.mockImplementationOnce(async () => {
      first.open();
      await release.wait;
      f.steps.push("fim do efeito");
      return { content: [] };
    });
    const cron = source.startsWith("cron");
    const failure = source.endsWith("erro") ? new Error("privado-tardio") : null;
    if (cron) schedule(f.options.home, ["job"]);
    if (cron || failure) {
      // O WS rejeita argumentos truncados ao montar tool.start. Para o cron,
      // provoque uma exceção no despacho da irmã pelo registro real.
      const dispatch = original(ToolRegistry.prototype, "dispatch");
      vi.spyOn(ToolRegistry.prototype, "dispatch").mockImplementation(function (
        this: ToolRegistry,
        ...args
      ) {
        if (args[0] === "segunda") throw new Error("falha da irmã");
        const result = dispatch.apply(this, args);
        return result.then((value) => {
          if (failure && args[0] === call.name) throw failure;
          return value;
        });
      });
    }
    const { ready, shutdown } = waitUntilBound(f.options);
    const done = runDashboard(f.options).catch((error: unknown) => error);
    let ws: WebSocket | undefined;
    try {
      await ready;
      if (!cron) ws = await submitted(f, [2]);
      await first.wait;
      await vi.waitFor(() => {
        if (cron) expect(f.options.stderr.mock.calls.flat().join("")).toContain("phase=callback");
        else expect(ended).toHaveBeenCalledOnce();
      });
      if (source === "desconectado" && ws) {
        ws.close();
        await once(ws, "close");
      }
      shutdown();
      await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 60))]);
      const early = f.steps.slice();
      release.open();
      expect(await done).toBe(failure ?? 0);
      expect(early).not.toContain("core");
      expect(f.steps.indexOf("fim do efeito")).toBeGreaterThanOrEqual(0);
      expect(f.steps.indexOf("core")).toBeGreaterThan(f.steps.indexOf("fim do efeito"));
      expect(f.steps.at(-1)).toBe("db");
      expect(f.closeSession).toHaveBeenCalledOnce();
      expect(f.complete).toHaveBeenCalledOnce();
      expect(f.callTool).toHaveBeenCalledOnce();
    } finally {
      release.open();
      shutdown();
      ws?.terminate();
      await done;
    }
  },
);

it.each([true, false])(
  "preserva cada ocorrência ainda pendente no mesmo ciclo, sinal = %s",
  async (stop) => {
    const f = fixture();
    const cron = schedule(f.options.home, ["a", "b", "c"]);
    const entered = gate();
    const release = gate();
    f.complete.mockImplementationOnce(async () => {
      entered.open();
      await release.wait;
      return reply;
    });
    const { ready, shutdown } = waitUntilBound(f.options);
    const done = runDashboard(f.options);
    try {
      await Promise.all([ready, entered.wait]);
      if (stop) shutdown();
      release.open();
      if (!stop) {
        await vi.waitFor(() => {
          expect(f.complete).toHaveBeenCalledTimes(3);
        });
        shutdown();
      }
      expect(await done).toBe(0);
      expect(f.complete).toHaveBeenCalledTimes(stop ? 1 : 3);
      const jobs = cron.list();
      const pending = jobs.filter((job) => isDue(job, { now: Date.now() / 1000 }));
      expect(pending.map((job) => job.name)).toEqual(stop ? ["b", "c"] : []);
      expect(jobs.filter((job) => job.last_run_at !== null)).toHaveLength(stop ? 1 : 3);
    } finally {
      release.open();
      shutdown();
      await done;
    }
  },
);

it("fecha os clientes mesmo se a nota da preferência falhar", async () => {
  const f = fixture("image");
  const cause = new Error("stderr");
  writeFileSync(
    join(f.options.home, "auth.json"),
    JSON.stringify({
      openai: { auth_mode: "subscription", acknowledged_tos_risk: true, preference: "api_key" },
    }),
  );
  f.options.stderr.mockImplementationOnce(() => {
    throw cause;
  });
  const error = (await rejection(f.run("dashboard"))) as AggregateError;
  expect(f.clients).toHaveBeenCalledOnce();
  expect(f.steps).toEqual(["image"]);
  expect(error.cause).toBe(cause);
  expect(error.errors).toEqual([cause, ...f.causes]);
  expect(f.complete).not.toHaveBeenCalled();
  expect(connections).toHaveLength(0);
});

it("preserva erro de registro mesmo após o sinal síncrono e repetido", async () => {
  const f = fixture("core");
  const cause = new Error("callback");
  const done = runDashboard({
    ...f.options,
    registerShutdownTrigger(stop) {
      stop();
      stop();
      throw cause;
    },
  });
  const error = (await rejection(done)) as AggregateError;
  expect(error.cause).toBe(cause);
  expect(error.errors).toEqual([cause, ...f.causes]);
  expect(f.drain).toHaveBeenCalledOnce();
  expect(f.workflow).toHaveBeenCalledExactlyOnceWith("signal");
  expect(f.steps.at(-1)).toBe("db");
});

it("fecha os clientes do chat se a escolha de streaming falhar antes de montar o transporte", async () => {
  const f = fixture("image");
  const error = new Error("opção inválida");
  const flags = f.options.flags;
  const has = flags.has.bind(flags);
  vi.spyOn(flags, "has").mockImplementation((name) => {
    if (name === "--json") throw error;
    return has(name);
  });
  const failure = (await rejection(f.run("chat"))) as AggregateError;
  expect(f.clients).toHaveBeenCalledOnce();
  expect(f.steps).toEqual(["image"]);
  expect(failure.cause).toBe(error);
  expect(failure.errors).toEqual([error, ...f.causes]);
  expect(connections).toHaveLength(0);
});

it("fecha o transporte do WS se o turno falhar antes de assumir a limpeza", async () => {
  const f = fixture();
  const ended = vi.spyOn(GatewaySessionRegistry.prototype, "endTurn");
  vi.spyOn(ConversationRuntime.prototype, "runTurn").mockRejectedValueOnce(new Error("sessão"));
  const { ready, shutdown } = waitUntilBound(f.options);
  const done = runDashboard(f.options);
  await ready;
  const ws = await submitted(f, [2]);
  try {
    await vi.waitFor(() => {
      expect(ended).toHaveBeenCalledOnce();
    });
    expect(f.clients).toHaveBeenCalledOnce();
  } finally {
    shutdown();
    ws.terminate();
    await done;
  }
  expect(f.clients).toHaveBeenCalledTimes(3);
  expect(f.complete).not.toHaveBeenCalled();
});

it.each(["ws", "cron"])(
  "preserva a causa ao fechar o transporte do turno interrompido (%s)",
  async (source) => {
    const f = fixture("core");
    const started = gate();
    const release = gate();
    const problem = new Error("privado-transporte");
    const close = vi.mocked(original(ChatCompletionsModel.prototype, "close"));
    const underlying = close.getMockImplementation();
    if (!underlying) throw new Error("sem transporte");
    close.mockImplementationOnce(async function (this: ChatCompletionsModel) {
      await underlying.call(this);
      throw problem;
    });
    f.complete.mockImplementationOnce(async () => {
      started.open();
      await release.wait;
      return reply;
    });
    if (source === "cron") schedule(f.options.home, ["job"]);
    const { ready, shutdown } = waitUntilBound(f.options);
    const done = rejection(runDashboard(f.options));
    await ready;
    const ws = source === "ws" ? await submitted(f, [2]) : undefined;
    try {
      await started.wait;
      shutdown();
      release.open();
      const failure = (await done) as AggregateError;
      expect(failure.cause).toBe(problem);
      expect(failure.errors).toEqual([problem, ...f.causes]);
      expect(f.clients).toHaveBeenCalledTimes(3);
      expect(f.steps.at(-1)).toBe("db");
    } finally {
      release.open();
      shutdown();
      ws?.terminate();
      await done;
    }
  },
);

for (const source of ["ws", "cron"] as const) {
  it.each(["conclui", "prazo", "cli"])(
    source + " conserva as falhas já observadas durante a espera física (%s)",
    async (mode) => {
      const f = fixture();
      const first = new Error("privado-A");
      const second = new Error("privado-transporte");
      const later = new Error("privado-B");
      const admitted = gate();
      const fail = gate();
      const closed = gate();
      const release = gate();
      const late = mode !== "conclui";
      const tool = { id: "a", name: "read_file", arguments: "{}", providerData: null };
      f.complete.mockResolvedValueOnce({
        ...reply,
        content: null,
        finishReason: "tool_calls",
        toolCalls: [tool, { ...tool, id: "b" }],
      });
      const calls = vi
        .spyOn(ToolRegistry.prototype, "dispatch")
        .mockImplementationOnce(async () => {
          await fail.wait;
          throw first;
        })
        .mockImplementationOnce(async () => {
          admitted.open();
          await release.wait;
          f.steps.push("fim B");
          if (late) throw later;
          return "{}";
        });
      const close = vi.mocked(original(ChatCompletionsModel.prototype, "close"));
      const underlying = close.getMockImplementation();
      if (!underlying) throw new Error("sem transporte");
      close.mockImplementationOnce(async function (this: ChatCompletionsModel) {
        await underlying.call(this);
        closed.open();
        throw second;
      });
      if (source === "cron") schedule(f.options.home, ["job"]);
      const { ready, shutdown } = waitUntilBound(f.options);
      const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.spyOn(triggers, "registerShutdownTrigger").mockImplementation(
        f.options.registerShutdownTrigger,
      );
      const cli = mode === "cli";
      const command = cli
        ? runCliOutcome(
            ["dashboard", "--provider", "ollama", "--model", "local", "--insecure", "--port", "0"],
            { ...f.options, stdout: f.options.stderr },
          )
        : runDashboard(f.options);
      let returned = false;
      const done = command
        .catch((error: unknown) => error)
        .finally(() => {
          returned = true;
        });
      await ready;
      const ws = source === "ws" ? await submitted(f, [2, 3]) : undefined;
      try {
        await admitted.wait;
        const disconnected = ws ? once(ws, "close") : undefined;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        shutdown();
        fail.open();
        await closed.wait;
        await disconnected;
        await setImmediate();
        await vi.advanceTimersByTimeAsync(29_999);
        expect(returned).toBe(false);
        expect(connections[0]?.database.open).toBe(true);
        expect(f.drain).not.toHaveBeenCalled();
        if (late) {
          await vi.advanceTimersByTimeAsync(1);
          expect(returned).toBe(true);
        } else release.open();
        const result = await done;
        if (late) {
          expect(connections[0]?.database.open).toBe(true);
          expect(f.drain).not.toHaveBeenCalled();
          release.open();
          await setImmediate();
        }
        expect(f.steps).toContain("fim B");
        expect(f.steps.indexOf("fim B")).toBeLessThan(f.steps.indexOf("core"));
        expect(f.steps.at(-1)).toBe("db");
        expect(f.drain).toHaveBeenCalledOnce();
        expect(f.closeSession).toHaveBeenCalledOnce();
        expect(f.complete).toHaveBeenCalledOnce();
        expect(calls).toHaveBeenCalledTimes(2);
        expect(connections[0]?.database.open).toBe(false);
        if (cli) {
          expect(result).toEqual({ code: 1, failed: true });
          const lines = f.options.stderr.mock.calls.flat().join("");
          expect(lines).toContain("deadline");
          expect(lines).toContain(source === "ws" ? "websocket" : "pending");
          expect(lines).not.toContain("privado-");
        } else {
          expect(result).toBeInstanceOf(AggregateError);
          const error = result as AggregateError;
          expect(error.cause).toBe(first);
          expect(error.errors[0]).toBe(first);
          expect(error.errors[1]).toBe(second);
          expect(error.errors).toHaveLength(late ? 3 : 2);
          if (late)
            expect(error.errors[2]).toMatchObject({ message: "shutdown deadline exceeded" });
        }
        expect(warning.mock.calls.flat().join("")).not.toContain("privado-");
      } finally {
        fail.open();
        release.open();
        shutdown();
        ws?.terminate();
        vi.useRealTimers();
        await done;
        await setImmediate();
      }
    },
  );
}
