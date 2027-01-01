import {
  authorized,
  checkCapacity,
  runCapacityAction,
  type CapacityContext,
} from "../orchestration/capacity-action.js";
import type { ToolRegistry } from "./registry.js";
import type { RegistryDispatch } from "./types.js";

// Só o host fornece o registro local, após instalar os handlers. Prefixo,
// nome declarado pelo modelo e argumentos nunca bastam para obter isenção.
function coordinates(registry: ToolRegistry | undefined, name: string): boolean {
  if (registry === undefined) return false;
  const toolset = registry.toolsetFor(name);
  switch (name) {
    case "delegate_task":
    case "spawn_session":
    case "steer_session":
    case "collect_session":
    case "run_workflow":
    case "vision_analyze": // análise através do cliente já limitado
      return toolset === name;
    case "workflow_status":
    case "workflow_list":
    case "workflow_pause":
    case "workflow_cancel":
    case "workflow_steer":
    case "workflow_notices":
    case "workflow_leaf_read":
      return toolset === "workflow";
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
  readonly registry?: ToolRegistry;
}
type BoundDispatch = RegistryDispatch & { readonly [binding]?: Binding };

interface Guard {
  readonly canStart?: () => boolean;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
  readonly registry?: ToolRegistry;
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
  wrap: (raw: RegistryDispatch) => RegistryDispatch,
  capacity?: CapacityContext,
  guard: Guard = {},
): RegistryDispatch {
  const current = base[binding];
  const context = capacity ?? current?.context;
  const raw = wrap(current?.base ?? base);
  if (context === undefined) return raw;
  const previous = current?.context;
  if (previous && (previous.repo !== context.repo || previous.origin !== context.origin)) {
    throw new Error("CAPACITY_CONTEXT_CONFLICT");
  }
  const registry = guard.registry ?? current?.registry;
  const generation = registry?.generation;
  const signals = [context.signal, previous?.signal, guard.signal].filter((s) => s !== undefined);
  const deadlines = [context.deadlineMs, previous?.deadlineMs, guard.deadlineMs].filter(
    (d) => d !== undefined,
  );
  const merged: CapacityContext = {
    ...context,
    ...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
    ...(deadlines.length ? { deadlineMs: Math.min(...deadlines) } : {}),
    canStart: () =>
      authorized(context.canStart()) &&
      (!previous || previous === context || authorized(previous.canStart())) &&
      (guard.canStart === undefined || authorized(guard.canStart())) &&
      registry?.generation === generation,
  };
  const dispatch: RegistryDispatch = async (name, args, kwargs) => {
    const execute = () => (kwargs === undefined ? raw(name, args) : raw(name, args, kwargs));
    if (coordinates(registry, name)) {
      checkCapacity(merged);
      return execute();
    }
    const signal = kwargs?.signal;
    const action =
      signal instanceof AbortSignal
        ? { ...merged, signal: merged.signal ? AbortSignal.any([merged.signal, signal]) : signal }
        : merged;
    return runCapacityAction(action, "tool", async (track) => {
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
    });
  };
  return Object.assign(dispatch, { [binding]: { base: raw, context: merged, registry } });
}
