// Issue #1009: `learn`'s schema, appended last to BUILTIN_DEFINITIONS so
// builtin-definitions.ts stays at the 800-line ceiling.
import type { ToolDefinition } from "../tools/types.js";

/** Prompt text. The Prompt Engineer reviews this string in the PR (#1009 AC-2). */
export const LEARN_DESCRIPTION =
  'Record one durable note a later session can reuse. lesson: a general way to do this kind of work. fact: a stable fact about the world the work touches. correction: a belief that turned out wrong, written as the correct version. used: a learning you were given that helped; pass its id and say in text how it helped. Write the note so it stands alone in a new session: name the tool, file, or system, never "this", "above", or "the user\'s request". Call it for an observation that would still help next time. Do not call it for a secret, a one-off fact about this case, or anything already in the template or the skill. A secret or an invisible character is refused. At most 8 notes per session (32 used marks); text at most 1000 bytes.';

export const LEARN_DEFINITION = {
  type: "function",
  function: {
    description: LEARN_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        type: {
          type: "string",
          enum: ["lesson", "fact", "correction", "used"],
          description: "lesson, fact, correction, or used.",
        },
        text: {
          type: "string",
          description: "One or two sentences, at most 1000 bytes.",
        },
        id: {
          type: "string",
          description: "For type used: the learning id (L- and 12 hex digits).",
        },
      },
      required: ["type", "text"],
    },
    name: "learn",
  },
} as const satisfies ToolDefinition;
