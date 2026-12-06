// Issue #970 (épico #969): `workflow_save`'s schema, appended LAST to
// `BUILTIN_DEFINITIONS` — kept in its own module so `builtin-definitions.ts`
// stays under the repo's 800-line contract (`contratos`, arquivo-grande).
import type { ToolDefinition } from "./types.js";

export const WORKFLOW_SAVE_DEFINITION = {
  type: "function",
  function: {
    description:
      "Save a complete run as a reusable template under a NEW ref (never overwrites). For adaptations copy revises={ref,hash} from workflow_templates(name), otherwise omit or use null.",
    parameters: {
      type: "object",
      properties: {
        revises: {
          type: ["object", "null"],
          properties: { ref: { type: "string" }, hash: { type: "string" } },
          required: ["ref", "hash"],
          additionalProperties: false,
        },
        run_id: { type: "string" },
        ref: { type: "string", description: "[a-z0-9][a-z0-9_-]{0,63}." },
        description: { type: "string", description: "Purpose (max 1024 chars)." },
      },
      required: ["run_id", "ref", "description"],
    },
    name: "workflow_save",
  },
} as const satisfies ToolDefinition;
