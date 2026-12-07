import { DEFAULT_LEAF_MAX_ITERATIONS } from "./engine-contract.js";
import { asRecord, resolveNodeSchema, routingOf } from "./engine-utils.js";
import { MAX_NODE_MAX_ITERATIONS } from "./nodes.js";
import type { ChildSpawnRequest } from "./runtime.js";
import type { TierMap } from "./tiers.js";
import type { Node } from "./types.js";

type Fields = Readonly<Record<string, unknown>>;
interface Position {
  readonly role: string;
  readonly itemIndex?: number;
}

// Bodies and pipeline stages already spawn with their effective fields.
// Branches and panel synthesis spawn with the outer node, so look up the
// declared sub-object. Never take policy from a prompt after interpolation.
function leafFields(node: Node, position: Position): Fields | null {
  if (position.role === "judge.synthesis") return asRecord(node.fields.synthesize);
  if (position.role === "parallel.branch") {
    const branches = node.fields.branches;
    return Array.isArray(branches) && position.itemIndex !== undefined
      ? asRecord(branches[position.itemIndex])
      : null;
  }
  return node.fields;
}

export function resolveLeafRequestOptions(
  node: Node,
  tiers: TierMap,
  validationSchema: Fields | null,
  position: Position,
  schemas: Fields,
) {
  const fields = leafFields(node, position);
  const toolLess = fields?.tool_less === true;
  const responseSchema = validationSchema ?? (toolLess ? resolveNodeSchema(fields, schemas) : null);
  // A pipeline validates outside collectLeaf and owns its respawn budget.
  // Force the response there too, without adding a second correction loop.
  const schema = position.role === "pipeline.stage" ? validationSchema : responseSchema;
  const spawn: Pick<ChildSpawnRequest, "maxIterations" | "toolLess" | "forcedTool"> = {
    maxIterations: Object.hasOwn(node.fields, "max_iterations")
      ? Math.min(Number(node.fields.max_iterations), MAX_NODE_MAX_ITERATIONS)
      : DEFAULT_LEAF_MAX_ITERATIONS,
    ...(toolLess ? { toolLess: true } : {}),
    ...(toolLess && responseSchema !== null
      ? { forcedTool: Object.freeze({ name: "StructuredOutput", schema: responseSchema }) }
      : {}),
  };
  return { routing: routingOf(node, tiers), schema, spawn };
}
