import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import {
  capacityAuthorized,
  localCapacity,
  mergeCapacity,
  type CapacityGuard,
  runToolCapacityAction,
  type EnterTool,
  type ToolCapacityTransition,
  type CapacityContext,
} from "../orchestration/capacity-action.js";
import type { ToolRegistry } from "./registry.js";
import type { RegistryDispatch, ToolArguments } from "./types.js";

// Só o host fornece o registro local, após instalar os handlers. Prefixo,
// nome declarado pelo modelo e argumentos nunca bastam para obter isenção.
function coordinates(registry: ToolRegistry | undefined, name: string): boolean {
  if (registry === undefined) return false;
  switch (name) {
    case "delegate_task":
    case "spawn_session":
    case "steer_session":
    case "collect_session":
    case "run_workflow":
    case "vision_analyze": // análise através do cliente já limitado
      return registry.toolsetFor(name) === name;
    case "workflow_status":
    case "workflow_audit":
    case "workflow_list":
    case "workflow_pause":
    case "workflow_cancel":
    case "workflow_steer":
    case "workflow_notices":
    case "workflow_leaf_read":
      return registry.toolsetFor(name) === "workflow";
    default:
      return false;
  }
}

function terminalCleanupFailed(output: string): boolean {
  // A interface do supervisor Mac e do PTY devolve erros no envelope.
  // Nunca procurar um marcador na saída de um comando bem-sucedido.
  if (!output.startsWith('{"error":')) return false;
  const value = JSON.parse(output) as { error: unknown };
  return (
    typeof value.error === "string" &&
    /macOS cleanup failed|PTY (?:termination failed|did not exit|cleanup failed)/u.test(value.error)
  );
}

const binding = Symbol("capacity");
interface Binding {
  readonly base: RegistryDispatch;
  readonly context: CapacityContext;
  readonly entry: AsyncLocalStorage<DispatchEntry>;
  readonly observe: Guard["observe"];
  readonly refusal: Guard["refusal"];
  readonly registry?: ToolRegistry;
}
type BoundDispatch = RegistryDispatch & { readonly [binding]?: Binding };

export type ToolCapacityEvent = Readonly<
  { id: string; kind: "tool" | "coordinator" } & ToolCapacityTransition
>;

interface Guard extends CapacityGuard {
  readonly observe?: (event: ToolCapacityEvent) => void | Promise<void>;
  readonly registry?: ToolRegistry;
  /** Só um modo declarado pode personalizar a recusa. A fila usa um
   * formatador separado e pode capturar a consulta no enfileiramento. */
  readonly refusal?:
    | { readonly mode: "direct" }
    | {
        readonly mode: "queue";
        readonly format?: (name: string, args: ToolArguments) => string | Promise<string>;
      };
}

type DispatchEntry = (
  name: string,
  args: ToolArguments,
  execute: Parameters<EnterTool>[0],
  refuseDirect: () => Promise<string>,
  signal: AbortSignal | undefined,
) => Promise<string>;

function toolEntry(
  base: RegistryDispatch,
  entry: AsyncLocalStorage<DispatchEntry>,
): RegistryDispatch {
  return async (name, args, kwargs) => {
    const enter = entry.getStore();
    if (!enter) throw new Error("CAPACITY_ENTRY_OUTSIDE_SCOPE");
    const execute = () => (kwargs === undefined ? base(name, args) : base(name, args, kwargs));
    const signal = kwargs?.signal;
    return enter(
      name,
      args,
      async (track) => {
        if (name !== "terminal") return execute();
        try {
          const output = await execute();
          if (terminalCleanupFailed(output))
            track(Promise.reject(new Error("CAPACITY_CLEANUP_UNCONFIRMED")));
          return output;
        } catch (error) {
          track(Promise.reject(new Error("CAPACITY_CLEANUP_UNCONFIRMED")));
          throw error;
        }
      },
      execute,
      signal instanceof AbortSignal ? signal : undefined,
    );
  };
}

function toolObservation(
  observer: NonNullable<Guard["observe"]>,
  coordinate: boolean,
): (transition: ToolCapacityTransition) => void {
  const id = randomUUID();
  const kind = coordinate ? "coordinator" : "tool";
  const pending: ToolCapacityEvent[] = [];
  let scheduled = false;
  return (transition) => {
    pending.push(Object.freeze({ ...transition, id, kind }));
    // Só publique depois da decisão. O observador não concorre com a
    // própria admissão, mesmo quando o sandbox precisa aguardar.
    if (transition.phase === "queued" || transition.phase === "reserved" || scheduled) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      for (const event of pending.splice(0)) {
        void Promise.resolve()
          .then(() => observer(event))
          .catch(() => {
            process.emitWarning("CAPACITY_OBSERVER_FAILED");
          });
      }
    });
  };
}

export function withToolCapacity(
  base: RegistryDispatch,
  capacity?: CapacityContext,
  registry?: ToolRegistry,
): RegistryDispatch {
  if (capacity === undefined) return base;
  return composeToolCapacity(
    base,
    (raw) => raw,
    capacity,
    registry === undefined ? {} : { registry },
  );
}

/** Compõe verificações locais na mesma fronteira, mantendo a admissão
 * por fora do sandbox. Ele julga a chamada com as regras vigentes DEPOIS
 * da espera, sem repetir verificações que produzem efeitos como o taint. */
export function composeToolCapacity(
  base: BoundDispatch,
  wrap: (raw: RegistryDispatch, context?: CapacityContext) => RegistryDispatch,
  capacity?: CapacityContext,
  guard: Guard = {},
): RegistryDispatch {
  const current = base[binding];
  const context = capacity === undefined ? current?.context : capacity;
  const original = current?.base ?? base;
  if (context === undefined) return wrap(original);
  const registry = guard.registry ?? current?.registry;
  const refusal = guard.refusal ?? current?.refusal;
  if (refusal !== undefined && registry === undefined)
    throw new Error("CAPACITY_REFUSAL_REGISTRY_REQUIRED");
  const generation = registry?.generation;
  const merged = mergeCapacity(context, current?.context, {
    ...guard,
    canStart: () =>
      (guard.canStart === undefined || capacityAuthorized(guard.canStart())) &&
      registry?.generation === generation,
  });
  const entry = current?.entry ?? new AsyncLocalStorage<DispatchEntry>();
  const observe = guard.observe ?? current?.observe;
  const raw = wrap(current ? original : toolEntry(original, entry), merged);
  const dispatch: RegistryDispatch = async (name, args, kwargs) => {
    const signal = kwargs?.signal;
    const action =
      signal instanceof AbortSignal
        ? { ...merged, signal: merged.signal ? AbortSignal.any([merged.signal, signal]) : signal }
        : merged;
    const coordinate = coordinates(registry, name);
    const execute = () => {
      if (coordinate && name === "vision_analyze") {
        return raw(name, args, { ...kwargs, [localCapacity]: action });
      }
      return kwargs === undefined ? raw(name, args) : raw(name, args, kwargs);
    };
    return runToolCapacityAction(
      action,
      coordinate,
      (enter) =>
        entry.run((target, targetArgs, perform, refuseDirect, lastSignal) => {
          if (coordinate && target !== name) {
            return Promise.reject(new Error("CAPACITY_COORDINATOR_CHANGED"));
          }
          // O registro confiável determina se há um handler. O adaptador
          // original conserva sua resposta de recusa para um nome ausente.
          const registered =
            registry === undefined
              ? perform
              : (track: Parameters<typeof perform>[0]) =>
                  registry.withDispatchAdmission(target, () => perform(track));
          return enter(registered, {
            signal: lastSignal,
            refusal: () => {
              if (registry?.toolsetFor(target) !== null) return undefined;
              const format = refusal?.mode === "queue" ? refusal.format : undefined;
              const refuse =
                refusal?.mode === "direct"
                  ? refuseDirect
                  : format === undefined
                    ? undefined
                    : () => format(target, targetArgs);
              return () => registry.formatDispatchRefusal(target, refuse, targetArgs);
            },
          });
        }, execute),
      observe && toolObservation(observe, coordinate),
    );
  };
  return Object.assign(dispatch, {
    [binding]: { base: raw, context: merged, registry, entry, observe, refusal },
  });
}
