import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { CapacityContext } from "../src/orchestration/capacity-action.js";
import { CapacityRepository } from "../src/state/capacity-repository.js";
import { openStateDatabase, type StateConnection } from "../src/state/connection.js";
import {
  composeToolCapacity,
  withToolCapacity,
  type ToolCapacityEvent,
} from "../src/tools/capacity.js";
import { toolError } from "../src/tools/envelope.js";
import { ToolRegistry } from "../src/tools/registry.js";

const clock = Date.now;
let root: string;
let db: StateConnection;
let repo: CapacityRepository;
let context: CapacityContext;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lohra-entrada-"));
  db = openStateDatabase(join(root, "state.db"));
  repo = new CapacityRepository(db.database, 1, { now: clock });
  context = {
    repo,
    origin: "origem-privada",
    canStart: () => true,
    wait: { attempts: 120, intervalMs: 5 },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function phases() {
  return db.database
    .prepare("SELECT phase FROM capacity_operations ORDER BY generation")
    .pluck()
    .all();
}

function occupy() {
  const other = new CapacityRepository(db.database, 1, { now: clock });
  const ticket = other.enqueue({ id: "titular", origin: "outra", kind: "tool" });
  expect(other.reserve(ticket) && other.start(ticket)).toBe(true);
  return () => {
    expect(other.complete(ticket)).toBe(true);
  };
}

it("espera, reserva, confere e ingressa uma vez através da composição", async () => {
  const release = occupy();
  const preflight = barrier();
  const enter = barrier();
  const executing = barrier();
  const finish = barrier();
  const effects: string[] = [];
  const start = vi.spyOn(repo, "start");
  const complete = vi.spyOn(repo, "complete");
  const cancel = vi.spyOn(repo, "cancel");
  const reserve = vi.spyOn(repo, "reserve");
  const canStart = vi.fn(() => true);
  const executor = vi.fn(async () => {
    effects.push("executor");
    executing.resolve();
    await finish.promise;
    return "resultado";
  });
  const base = withToolCapacity(executor, { ...context, canStart });
  const dispatch = composeToolCapacity(base, (raw) => async (name, args) => {
    effects.push("conferência com efeito");
    preflight.resolve();
    await enter.promise;
    return raw(name, args);
  });
  const task = dispatch("ferramenta", {});
  expect(phases()).toEqual(["active", "queued"]);
  expect(effects).toEqual([]);
  release();
  await preflight.promise;
  expect(phases()).toEqual(["reserved"]);
  expect(reserve.mock.results.filter(({ value }) => value === true)).toHaveLength(1);
  expect(effects).toEqual(["conferência com efeito"]);
  expect(start).not.toHaveBeenCalled();
  const checks = canStart.mock.calls.length;
  enter.resolve();
  await executing.promise;
  expect(canStart.mock.calls.length).toBeGreaterThan(checks);
  expect(phases()).toEqual(["active"]);
  expect(effects).toEqual(["conferência com efeito", "executor"]);
  finish.resolve();
  await expect(task).resolves.toBe("resultado");
  expect(start).toHaveBeenCalledTimes(1);
  expect(executor).toHaveBeenCalledTimes(1);
  expect(complete).toHaveBeenCalledTimes(1);
  expect(cancel).not.toHaveBeenCalled();
  expect(phases()).toEqual([]);
});

it("um veto após a reserva não marca início e cede a vaga ao próximo", async () => {
  const preflight = barrier();
  const enter = barrier();
  const cancel = vi.spyOn(repo, "cancel");
  const start = vi.spyOn(repo, "start");
  const executor = vi.fn(() => Promise.resolve("perfeito"));
  const base = withToolCapacity(executor, context);
  const dispatch = composeToolCapacity(base, (raw) => async (name, args) => {
    if (name === "recusada") {
      preflight.resolve();
      await enter.promise;
      return toolError("veto privado");
    }
    return raw(name, args);
  });
  const denied = dispatch("recusada", {});
  await preflight.promise;
  const next = dispatch("seguinte", {});
  expect(phases()).toEqual(["reserved", "queued"]);
  expect(executor).not.toHaveBeenCalled();
  enter.resolve();
  await expect(denied).resolves.toBe(toolError("veto privado"));
  await expect(next).resolves.toBe("perfeito");
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(start).toHaveBeenCalledTimes(1);
  expect(executor).toHaveBeenCalledExactlyOnceWith("seguinte", {});
  expect(phases()).toEqual([]);
});

it("retira o cancelamento da fila antes de conferir intenções", async () => {
  const signal = new AbortController();
  const release = occupy();
  const pending = vi.spyOn(repo, "cancelQueued");
  const cancel = vi.spyOn(repo, "cancel");
  const preflight = vi.fn();
  const executor = vi.fn(() => Promise.resolve("indevido"));
  const dispatch = composeToolCapacity(
    executor,
    (raw) => (name, args) => {
      preflight();
      return raw(name, args);
    },
    context,
  );
  try {
    const task = dispatch("local", {}, { signal: signal.signal });
    expect(phases()).toEqual(["active", "queued"]);
    signal.abort(new Error("motivo privado"));
    await expect(task).rejects.toThrow("CAPACITY_CANCELLED");
    expect(phases()).toEqual(["active"]);
    expect(pending).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
    expect(preflight).not.toHaveBeenCalled();
    expect(executor).not.toHaveBeenCalled();
  } finally {
    release();
  }
});

it("uma falha na conferência do terminal baixa a reserva sem suspeita de execução", async () => {
  const failure = new Error("falha privada");
  const reservation = vi.spyOn(repo, "cancel");
  const uncertain = vi.spyOn(repo, "uncertain");
  const base = vi.fn(() => Promise.resolve("indevido"));
  const dispatch = composeToolCapacity(base, () => () => Promise.reject(failure), context);
  await expect(dispatch("terminal", {})).rejects.toBe(failure);
  expect(base).not.toHaveBeenCalled();
  expect(reservation).toHaveBeenCalledTimes(1);
  expect(uncertain).not.toHaveBeenCalled();
  expect(phases()).toEqual([]);
});

it.each(["sinal", "prazo", "geração", "host"] as const)(
  "confere %s novamente entre reserva e executor",
  async (veto) => {
    let authorized = true;
    let now = 100;
    const signal = new AbortController();
    const preflight = barrier();
    const enter = barrier();
    const registry = new ToolRegistry();
    const executor = vi.fn(() => Promise.resolve("indevido"));
    const register = (handler: typeof executor) => {
      registry.register({
        name: "local",
        toolset: "local",
        schema: { description: "", parameters: {} },
        handler,
      });
    };
    register(executor);
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const cancel = vi.spyOn(repo, "cancel");
    const start = vi.spyOn(repo, "start");
    const dispatch = composeToolCapacity(
      registry.dispatch.bind(registry),
      (raw) => async (name, args) => {
        preflight.resolve();
        await enter.promise;
        return raw(name, args);
      },
      { ...context, deadlineMs: 200, canStart: () => authorized },
      { registry },
    );
    const release = occupy();
    const task = dispatch("local", {}, { signal: signal.signal });
    expect(phases()).toEqual(["active", "queued"]);
    release();
    await preflight.promise;
    expect(phases()).toEqual(["reserved"]);
    const reasons = {
      sinal: "CAPACITY_CANCELLED",
      prazo: "CAPACITY_DEADLINE",
      geração: "CAPACITY_DENIED",
      host: "CAPACITY_DENIED",
    };
    if (veto === "sinal") signal.abort(new Error("motivo privado"));
    if (veto === "prazo") now = 200;
    if (veto === "geração") {
      registry.overrideHandlers({ local: executor });
    }
    if (veto === "host") authorized = false;
    enter.resolve();
    await expect(task).rejects.toThrow(reasons[veto]);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
    expect(executor).not.toHaveBeenCalled();
    expect(phases()).toEqual([]);
  },
);

it("preserva o caminho original e permite coordenar um filho com uma vaga", async () => {
  const registry = new ToolRegistry();
  const dispatchRegistry = registry.dispatch.bind(registry);
  const physical = vi.fn(() => {
    expect(phases()).toEqual(["active"]);
    return "filho";
  });
  const schema = { description: "", parameters: {} };
  registry.register({ name: "local", toolset: "local", schema, handler: physical });
  registry.register({
    name: "delegate_task",
    toolset: "delegate_task",
    schema,
    handler: () => {
      expect(phases()).toEqual([]);
      return child("local", {});
    },
  });
  expect(withToolCapacity(dispatchRegistry)).toBe(dispatchRegistry);
  const start = vi.spyOn(repo, "start");
  const events: ToolCapacityEvent[] = [];
  const child = composeToolCapacity(
    composeToolCapacity(dispatchRegistry, (raw) => raw, context, {
      registry,
      observe(event) {
        events.push(event);
      },
    }),
    (raw) => (name, args) => raw(name, args),
  );
  await expect(child("delegate_task", {})).resolves.toBe("filho");
  expect(physical).toHaveBeenCalledTimes(1);
  expect(start).toHaveBeenCalledTimes(1);
  expect(phases()).toEqual([]);
  expect(events.filter(({ kind }) => kind === "coordinator").map(({ phase }) => phase)).toEqual([
    "entered",
    "finished",
  ]);
  expect(events.filter(({ kind }) => kind === "tool").map(({ phase }) => phase)).toEqual([
    "queued",
    "reserved",
    "entered",
    "finished",
  ]);
});

it("não transmite a isenção do coordenador para uma ação substituída", async () => {
  const registry = new ToolRegistry();
  registry.register({
    name: "delegate_task",
    toolset: "delegate_task",
    schema: { description: "", parameters: {} },
    handler: () => "coordenou",
  });
  const physical = vi.fn(() => Promise.resolve("indevido"));
  const dispatch = composeToolCapacity(physical, (raw) => () => raw("local", {}), context, {
    registry,
  });
  await expect(dispatch("delegate_task", {})).rejects.toThrow("CAPACITY_COORDINATOR_CHANGED");
  expect(physical).not.toHaveBeenCalled();
  expect(phases()).toEqual([]);
});

it("encerra somente após a ação ativa mesmo quando uma camada deixa de aguardar", async () => {
  const started = barrier();
  const caller = barrier();
  const executor = barrier();
  const complete = vi.spyOn(repo, "complete");
  const dispatch = composeToolCapacity(
    async () => {
      started.resolve();
      await executor.promise;
      return "acabou";
    },
    (raw) => (name, args) => Promise.race([raw(name, args), caller.promise.then(() => "prazo")]),
    context,
  );
  const task = dispatch("local", {});
  await started.promise;
  caller.resolve();
  try {
    await expect(task).resolves.toBe("prazo");
    expect(phases()).toEqual(["active"]);
    expect(complete).not.toHaveBeenCalled();
  } finally {
    executor.resolve();
  }
  await vi.waitFor(() => {
    expect(phases()).toEqual([]);
  });
  expect(complete).toHaveBeenCalledTimes(1);
});

it("impede ingresso atrasado após o veto e ingresso repetido na mesma reserva", async () => {
  const allow = barrier();
  const physical = vi.fn(() => Promise.resolve("feito"));
  let late: Promise<unknown> | undefined;
  const dispatch = composeToolCapacity(
    physical,
    (raw) => async (name, args) => {
      if (name === "vetada") {
        late = allow.promise.then(() => raw(name, args)).catch((error: unknown) => error);
        return toolError("vetada");
      }
      const result = await raw(name, args);
      await expect(raw(name, args)).rejects.toThrow(/^CAPACITY_/u);
      return result;
    },
    context,
  );
  await expect(dispatch("vetada", {})).resolves.toBe(toolError("vetada"));
  allow.resolve();
  const failure = await late;
  expect(failure).toBeInstanceOf(Error);
  expect(String(failure)).toMatch(/^Error: CAPACITY_/u);
  expect(physical).not.toHaveBeenCalled();
  await expect(dispatch("permitida", {})).resolves.toBe("feito");
  expect(physical).toHaveBeenCalledTimes(1);
  expect(phases()).toEqual([]);
});

it.each([false, true])("observação %s preserva resultados, falhas e efeitos", async (observed) => {
  const events: ToolCapacityEvent[] = [];
  const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  const execute = vi.fn((name: string) => {
    if (name === "terminal") return Promise.reject(new Error("erro privado"));
    if (name === "falha") return Promise.resolve(toolError("resposta privada"));
    return Promise.resolve("resultado privado");
  });
  const dispatch = composeToolCapacity(
    execute,
    (raw) => (name, args, kwargs) =>
      name === "veto" ? Promise.resolve(toolError("veto privado")) : raw(name, args, kwargs),
    context,
    observed
      ? {
          observe(event) {
            events.push(event);
          },
        }
      : {},
  );
  const args = { path: "/caminho-privado", text: "argumento-privado" };
  const signal = AbortSignal.abort("cancelamento privado");
  await expect(dispatch("ok", args)).resolves.toBe("resultado privado");
  await expect(dispatch("veto", args)).resolves.toBe(toolError("veto privado"));
  await expect(dispatch("ok", args, { signal })).rejects.toThrow("CAPACITY_CANCELLED");
  await expect(dispatch("falha", args)).resolves.toBe(toolError("resposta privada"));
  await expect(dispatch("terminal", args)).rejects.toThrow("erro privado");
  await vi.waitFor(() => {
    expect(phases()).toEqual(["uncertain"]);
  });
  expect(execute.mock.calls.map(([name]) => name)).toEqual(["ok", "falha", "terminal"]);
  expect(warning).toHaveBeenCalledWith("CAPACITY_CLEANUP_UNCONFIRMED");
  const ids = [...new Set(events.map((event) => event.id))];
  expect(ids).toHaveLength(observed ? 5 : 0);
  if (observed) {
    expect(ids.every((id) => /^[a-f0-9-]{36}$/u.test(id))).toBe(true);
    expect(events.every(({ kind }) => kind === "tool")).toBe(true);
    expect(
      ids.map((id) =>
        events
          .filter((event) => event.id === id)
          .map((event) => (event.phase === "finished" ? event.outcome : event.phase)),
      ),
    ).toEqual([
      ["queued", "reserved", "entered", "succeeded"],
      ["queued", "reserved", "denied"],
      ["cancelled"],
      ["queued", "reserved", "entered", "failed"],
      ["queued", "reserved", "entered", "uncertain"],
    ]);
    expect(JSON.stringify(events)).not.toMatch(/privad|terminal|caminho|argumento/u);
  }
});

it.each(["síncrona", "assíncrona"])(
  "uma falha %s do observador conserva o resultado",
  async (mode) => {
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const dispatch = composeToolCapacity(
      () => Promise.resolve("feito"),
      (raw) => raw,
      context,
      {
        observe: () => {
          const failure = new Error("observador privado");
          if (mode === "assíncrona") return Promise.reject(failure);
          throw failure;
        },
      },
    );
    await expect(dispatch("local", {})).resolves.toBe("feito");
    expect(phases()).toEqual([]);
    await vi.waitFor(() => {
      expect(warning).toHaveBeenCalledTimes(4);
    });
    expect(warning.mock.calls).toEqual(
      Array.from({ length: 4 }, () => ["CAPACITY_OBSERVER_FAILED"]),
    );
  },
);
