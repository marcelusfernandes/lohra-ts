import { detectDangerousCommand } from "./approval.js";
import { toolError } from "./envelope.js";
import type { RegistryDispatch, ToolArguments, ToolDefinition } from "./types.js";

export const CHILD_EXCLUDED_TOOLS = Object.freeze([
  "delegate_task",
  "memory",
  "skill_view",
  "skill_manage",
  "session_search",
  "cronjob",
  "vision_analyze",
  "image_gen",
  "spawn_session",
  "steer_session",
  "collect_session",
  "run_workflow",
  "workflow_status",
  "workflow_audit",
  "workflow_notices",
  "workflow_notices_ack",
  "workflow_leaf_read",
  "workflow_steer",
  "workflow_preview",
  "workflow_list",
  "workflow_pause",
  "workflow_cancel",
  "workflow_templates",
  "workflow_save",
  "list_models",
  "learn",
] as const);

const excluded = new Set<string>(CHILD_EXCLUDED_TOOLS);

function frozenClone<T>(value: T): T {
  const clone = structuredClone(value);
  const freeze = (current: unknown): void => {
    if (current === null || typeof current !== "object" || Object.isFrozen(current)) return;
    for (const child of Object.values(current)) freeze(child);
    Object.freeze(current);
  };
  freeze(clone);
  return clone;
}

/**
 * R1 (T19): child visibility is `parent − E` (the oracle's own deny-list
 * mechanism), not an allow-list intersection. See contract-t19 decision 1 —
 * this supersedes T09's allow-list hardening for visibility computation
 * only; `terminal.command` non-string/dangerous-command guards below are a
 * separate surface, untouched.
 */
export function childToolDefinitions(
  definitions: readonly ToolDefinition[],
): readonly ToolDefinition[] {
  return Object.freeze(
    definitions
      .filter((definition) => !excluded.has(definition.function.name))
      .map((definition) => frozenClone(definition)),
  );
}

export function createChildDispatch(
  base: RegistryDispatch,
): (name: string, args: ToolArguments) => Promise<string> {
  return async (name, args) => {
    if (excluded.has(name)) {
      return toolError(`the '${name}' tool is not available to subagents`);
    }
    // Argument-shape guard, not a dangerous-command refusal: a non-string
    // `command` never reaches detectDangerousCommand() below (which expects
    // a string to test its patterns against), so it gets its own
    // argument-error message instead of the policy's vocabulary.
    if (name === "terminal" && typeof args.command !== "string") {
      return toolError("'command' must be a string", { command: args.command });
    }
    if (name === "terminal") {
      const command = args.command as string;
      const dangerous = detectDangerousCommand(command);
      if (dangerous !== null) {
        // Same vocabulary as terminal.ts's own refusal (issue #577), with a
        // subagent prefix: no mode prompts a human, and the refusal is final
        // for this session.
        return toolError(
          `subagent command refused by the dangerous-command policy (${dangerous.description})`,
          { command, refusal: "final" },
        );
      }
    }
    return await base(name, args);
  };
}
