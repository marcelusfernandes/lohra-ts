import {
  localCapacity,
  mergeCapacity,
  type CapacityGuard,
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
    case "workflow_audit":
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

export type ToolCapacityEvent = Readonly<
  { id: string; kind: "tool" | "coordinator" } & (
    | { phase: "queued" | "reserved" | "entered" }
    | { phase: "finished"; outcome: "denied" | "cancelled" | "failed" | "succeeded" | "uncertain" }
  )
>;

interface Guard extends CapacityGuard {
  readonly observe?: (event: ToolCapacityEvent) => void;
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
  wrap: (raw: RegistryDispatch, context?: CapacityContext) => RegistryDispatch,
  capacity?: CapacityContext,
  guard: Guard = {},
): RegistryDispatch {
  if (guard.observe) throw new Error("not implemented: tool capacity observation");
  const current = base[binding];
  const context = capacity === undefined ? current?.context : capacity;
  const original = current?.base ?? base;
  if (context === undefined) return wrap(original);
  const registry = guard.registry ?? current?.registry;
  const generation = registry?.generation;
  const merged = mergeCapacity(context, current?.context, {
    ...guard,
    canStart: () =>
      registry?.generation === generation && (guard.canStart === undefined || guard.canStart()),
  });
  const raw = wrap(original, merged);
  const dispatch: RegistryDispatch = async (name, args, kwargs) => {
    const execute = () => (kwargs === undefined ? raw(name, args) : raw(name, args, kwargs));
    const signal = kwargs?.signal;
    const action =
      signal instanceof AbortSignal
        ? { ...merged, signal: merged.signal ? AbortSignal.any([merged.signal, signal]) : signal }
        : merged;
    if (coordinates(registry, name)) {
      checkCapacity(action);
      if (name === "vision_analyze") {
        const local = { ...kwargs, [localCapacity]: action };
        return raw(name, args, local);
      }
      return execute();
    }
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
