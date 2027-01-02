import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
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
import { testAsyncRefusal } from "./fixtures/entrada-na-ferramenta/recusa-assincrona.js";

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
  await vi.waitFor(() => {
    expect(events.filter(({ phase }) => phase === "finished")).toHaveLength(2);
  });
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
  const abort = new AbortController();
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
  const task = dispatch("local", {}, { signal: abort.signal });
  await started.promise;
  abort.abort();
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
  if (observed) {
    await vi.waitFor(() => {
      expect(events.filter(({ phase }) => phase === "finished")).toHaveLength(5);
    });
  }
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

it("conserva o retorno do registro ausente e registra ingresso apenas no handler existente", async () => {
  const events: ToolCapacityEvent[] = [];
  const registry = new ToolRegistry();
  const handler = vi.fn(() => "feito");
  registry.register({
    name: "local",
    toolset: "local",
    schema: { description: "", parameters: {} },
    handler,
  });
  const start = vi.spyOn(repo, "start");
  const dispatch = composeToolCapacity(registry.dispatch.bind(registry), (raw) => raw, context, {
    registry,
    observe(event) {
      events.push(event);
    },
  });
  const original = await registry.dispatch("ausente", {});
  await expect(dispatch("ausente", {})).resolves.toBe(original);
  expect(start).not.toHaveBeenCalled();
  expect(handler).not.toHaveBeenCalled();
  await expect(dispatch("local", {})).resolves.toBe("feito");
  expect(start).toHaveBeenCalledTimes(1);
  expect(handler).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => {
    expect(events.filter(({ phase }) => phase === "finished")).toHaveLength(2);
  });
  expect(events.filter(({ phase }) => phase === "entered")).toHaveLength(1);
  expect(events.filter((event) => event.id === events[0]?.id).map(({ phase }) => phase)).toEqual([
    "queued",
    "reserved",
    "finished",
  ]);
});

it("a troca de geração na conferência final impede que uma recusa chame um novo handler", async () => {
  const registry = new ToolRegistry();
  const handler = vi.fn(() => "indevido");
  let final = false;
  const dispatch = composeToolCapacity(
    registry.dispatch.bind(registry),
    (raw) => (name, args) => {
      final = true;
      return raw(name, args);
    },
    context,
    {
      registry,
      canStart() {
        if (final) {
          registry.register({
            name: "local",
            toolset: "local",
            schema: { description: "", parameters: {} },
            handler,
          });
        }
        return true;
      },
    },
  );
  await expect(dispatch("local", {})).rejects.toThrow("CAPACITY_DENIED");
  expect(handler).not.toHaveBeenCalled();
  expect(phases()).toEqual([]);
});

it.each(["sinal", "prazo"] as const)(
  "%s libera a reserva enquanto a conferência aguarda e recusa entrada tardia",
  async (mode) => {
    const ready = barrier();
    const continueFirst = barrier();
    const late = barrier();
    const flag = new AbortController();
    flag.signal.addEventListener(
      "abort",
      (event) => {
        event.stopImmediatePropagation();
      },
      { once: true },
    );
    const release = vi.spyOn(repo, "cancel");
    const executor = vi.fn((name: string) => Promise.resolve(name));
    const dispatch = composeToolCapacity(
      executor,
      (raw) => async (name, args) => {
        if (name === "primeira") {
          ready.resolve();
          await continueFirst.promise;
          try {
            return await raw(name, args);
          } finally {
            late.resolve();
          }
        }
        return raw(name, args);
      },
      context,
      mode === "prazo" ? { deadlineMs: Date.now() + 150 } : {},
    );
    const next = withToolCapacity(executor, context);
    const first = dispatch("primeira", {}, { signal: flag.signal }).catch(
      (error: unknown) => error,
    );
    await ready.promise;
    try {
      const second = next("segunda", {});
      const secondResult = second.catch((error: unknown) => error);
      expect(phases()).toEqual(["reserved", "queued"]);
      if (mode === "sinal") flag.abort(new Error("privado"));
      await vi.waitFor(
        () => {
          expect(executor).toHaveBeenCalledExactlyOnceWith("segunda", {});
        },
        { timeout: 400 },
      );
      expect(String(await first)).toContain(
        mode === "sinal" ? "CAPACITY_CANCELLED" : "CAPACITY_DEADLINE",
      );
      expect(await secondResult).toBe("segunda");
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      continueFirst.resolve();
      await late.promise;
      await first;
    }
    expect(executor).toHaveBeenCalledExactlyOnceWith("segunda", {});
    expect(release).toHaveBeenCalledTimes(1);
    expect(phases()).toEqual([]);
  },
);

it("uma rejeição privada tardia é tratada sem ocupar vaga nem substituir o cancelamento", async () => {
  const ready = barrier();
  const late = barrier();
  const abort = new AbortController();
  const report = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  const physical = vi.fn(() => Promise.resolve("indevido"));
  const dispatch = composeToolCapacity(
    physical,
    () => async () => {
      ready.resolve();
      await late.promise;
      throw new Error("detalhe privado da conferência");
    },
    context,
  );
  const task = dispatch("local", {}, { signal: abort.signal });
  await ready.promise;
  abort.abort();
  try {
    await expect(task).rejects.toThrow("CAPACITY_CANCELLED");
    expect(phases()).toEqual([]);
  } finally {
    late.resolve();
  }
  await vi.waitFor(() => {
    expect(report).toHaveBeenCalledExactlyOnceWith("CAPACITY_PREFLIGHT_FAILED");
  });
  expect(physical).not.toHaveBeenCalled();
});

it.each([false, true])(
  "observação %s preserva a entrada antes do prazo com vaga livre",
  async (observed) => {
    const events: ToolCapacityEvent[] = [];
    const execute = vi.fn(() => Promise.resolve("feito"));
    const dispatch = composeToolCapacity(
      execute,
      (raw) => async (name, args) => {
        await nextTurn();
        return raw(name, args);
      },
      { ...context, deadlineMs: Date.now() + 150 },
      observed
        ? {
            observe(event) {
              if (event.phase === "queued") {
                const end = performance.now() + 250;
                while (performance.now() < end) {
                  // Simula processamento síncrono local depois da notificação.
                }
              }
              events.push(event);
            },
          }
        : {},
    );
    await expect(dispatch("local", {})).resolves.toBe("feito");
    expect(execute).toHaveBeenCalledTimes(1);
    if (observed) {
      await vi.waitFor(() => {
        expect(events.map(({ phase }) => phase)).toEqual([
          "queued",
          "reserved",
          "entered",
          "finished",
        ]);
      });
    } else {
      expect(events).toEqual([]);
    }
  },
);

function observeAdmission(events: ToolCapacityEvent[], enabled: boolean) {
  if (!enabled) return {};
  return {
    observe(event: ToolCapacityEvent) {
      events.push(event);
    },
  };
}

function admitted(events: ToolCapacityEvent[]): string[] {
  return events.map((event) => (event.phase === "finished" ? event.outcome : event.phase));
}

it.each([false, true])(
  "confere o sinal do último encaminhamento com observação %s",
  async (observed) => {
    const events: ToolCapacityEvent[] = [];
    const final = new AbortController();
    const external = new AbortController();
    const execute = vi.fn(() => Promise.resolve("feito"));
    const cancel = vi.spyOn(repo, "cancel");
    const start = vi.spyOn(repo, "start");
    const dispatch = composeToolCapacity(
      execute,
      (raw) => (name, args) => raw(name, args, { signal: final.signal }),
      context,
      observeAdmission(events, observed),
    );
    const opts = { signal: external.signal };
    await expect(dispatch("local", {}, opts)).resolves.toBe("feito");
    expect(start).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledExactlyOnceWith("local", {}, { signal: final.signal });
    final.abort(new Error("motivo privado do encaminhamento"));
    await expect(dispatch("local", {}, opts)).rejects.toMatchObject({
      name: "AbortError",
      message: "CAPACITY_CANCELLED",
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(phases()).toEqual([]);
    await nextTurn();
    expect(admitted(events)).toEqual(
      observed
        ? ["queued", "reserved", "entered", "succeeded", "queued", "reserved", "cancelled"]
        : [],
    );
  },
);

it.each([false, true])("preserva a recusa do adaptador com observação %s", async (observed) => {
  const events: ToolCapacityEvent[] = [];
  const registry = new ToolRegistry();
  const handler = vi.fn(() => "efeito");
  registry.register({
    name: "local",
    toolset: "local",
    schema: { description: "", parameters: {} },
    handler,
  });
  const base = vi.fn(
    async (name: string, args: Readonly<Record<string, unknown>>) =>
      "host:" + (await registry.dispatch(name, args)),
  );
  const start = vi.spyOn(repo, "start");
  const cancel = vi.spyOn(repo, "cancel");
  const dispatch = composeToolCapacity(base, (raw) => raw, context, {
    registry,
    ...observeAdmission(events, observed),
  });
  await expect(dispatch("ausente", {})).resolves.toBe("host:" + toolError("Unknown tool: ausente"));
  expect(base).toHaveBeenCalledExactlyOnceWith("ausente", {});
  expect(handler).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledTimes(1);
  await expect(dispatch("local", {})).resolves.toBe("host:efeito");
  expect(handler).toHaveBeenCalledTimes(1);
  expect(start).toHaveBeenCalledTimes(1);
  expect(phases()).toEqual([]);
  await nextTurn();
  expect(admitted(events)).toEqual(
    observed ? ["queued", "reserved", "denied", "queued", "reserved", "entered", "succeeded"] : [],
  );
});

it.each([
  { observed: false, detached: true },
  { observed: true, detached: true },
  { observed: false, detached: false },
  { observed: true, detached: false },
])(
  "avisa falha de baixa apenas quando o resultado não a entregou ($observed/$detached)",
  async ({ observed, detached }) => {
    const events: ToolCapacityEvent[] = [];
    const entered = barrier();
    const execution = barrier();
    const caller = barrier();
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const complete = vi.spyOn(repo, "complete").mockReturnValue(false);
    const dispatch = composeToolCapacity(
      async () => {
        entered.resolve();
        await execution.promise;
        return "feito";
      },
      (raw) => (name, args) =>
        Promise.race([raw(name, args), caller.promise.then(() => "desistiu")]),
      context,
      observeAdmission(events, observed),
    );
    const task = dispatch("local", {});
    const outcome = task.catch((error: unknown) => error);
    await entered.promise;
    try {
      if (detached) {
        caller.resolve();
        await expect(outcome).resolves.toBe("desistiu");
      }
      expect(phases()).toEqual(["active"]);
    } finally {
      execution.resolve();
    }
    if (!detached) {
      expect(String(await outcome)).toBe("Error: CAPACITY_CLEANUP_FAILED");
    }
    await vi.waitFor(() => {
      expect(complete).toHaveBeenCalledTimes(1);
      expect(warning.mock.calls).toEqual(detached ? [["CAPACITY_CLEANUP_FAILED"]] : []);
      expect(admitted(events)).toEqual(
        observed ? ["queued", "reserved", "entered", "uncertain"] : [],
      );
    });
    expect(phases()).toEqual(["active"]);
  },
);

testAsyncRefusal(() => ({ context, phases }));
