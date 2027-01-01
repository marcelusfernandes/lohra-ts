import { bindToolActivity } from "../tools/tool-activity.js";
import { parseToolArguments } from "../tools/arguments.js";
import { builtinRegistry, composeDispatch, MemoryTool, type ToolRegistry } from "../tools/index.js";
import type { ToolDefinition } from "../tools/types.js";
import { MemoryStore } from "../memory/index.js";

export interface GatewayToolRuntime {
  readonly dispatch: (name: string, argumentsJson: string, call?: object) => Promise<string>;
  readonly toolNames: readonly string[];
  readonly toolDefinitions: readonly ToolDefinition[];
}

// The gateway is a "parent" surface (unlike T11's subagent), so it gets the
// full dispatch composition -- memory routed to a real MemoryStore/MemoryTool
// instead of the subagent's auto-deny path (L10). No allow-list: all 24
// registry tools are always available, in registry order (assertion 41).
// The dangerous-command gate is left with NO approval callback set, so
// ApprovalManager.require() denies by fail-safe absence of callback,
// producing terminal.ts's exact "command refused by the dangerous-command
// policy (...)" envelope (issue #577) -- deliberately different from T11's
// subagent auto-deny message (which carries a "subagent " prefix), per
// assertion 40.
export function createGatewayToolRuntime(
  home: string,
  sessionRegistry?: ToolRegistry,
): GatewayToolRuntime {
  const registry = sessionRegistry ?? builtinRegistry;
  const toolDefinitions = registry.getDefinitions();
  let dispatch = registry.dispatch.bind(registry);
  if (!sessionRegistry) {
    const memoryTool = new MemoryTool(new MemoryStore(home));
    dispatch = composeDispatch(dispatch, { memory: (args) => memoryTool.handle(args) });
  }
  return {
    async dispatch(name, argumentsJson, call) {
      const args = parseToolArguments(argumentsJson);
      const release = call === undefined ? undefined : bindToolActivity(call, args);
      try {
        return await dispatch(name, args);
      } finally {
        release?.();
      }
    },
    toolNames: toolDefinitions.map((definition) => definition.function.name),
    toolDefinitions,
  };
}

// tool_id restarts at tool_1 every turn (assertion 38) -- it is scoped to a
// single turn's execution, never persisted across turns or sessions. A
// fresh GatewayToolIdCounter per turn reproduces that exactly.
export class GatewayToolIdCounter {
  #next = 1;

  public nextId(): string {
    const id = `tool_${String(this.#next)}`;
    this.#next += 1;
    return id;
  }
}
