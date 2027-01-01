import type { CapacityContext } from "../orchestration/capacity-action.js";
import type { ToolRegistry } from "./registry.js";
import type { RegistryDispatch } from "./types.js";

export function withToolCapacity(
  _base: RegistryDispatch,
  _capacity?: CapacityContext,
  _registry?: ToolRegistry,
): RegistryDispatch {
  throw new Error("not implemented: withToolCapacity");
}
