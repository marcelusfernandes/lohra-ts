import { StateError } from "./errors.js";
import { safeInteger } from "./values.js";

export const WORKFLOW_COST_COLUMNS =
  "tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, reasoning_tokens";

export function workflowCostIntegers(values: readonly number[]): number[] {
  return values.map((value) => {
    if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
      throw new RangeError(
        "workflow cost must be finite, non-negative and in the safe integer range",
      );
    }
    return Math.trunc(value);
  });
}

function storedCount(value: unknown, field: string): number {
  if ((typeof value !== "bigint" && typeof value !== "number") || value < 0) {
    throw new StateError("SQLITE_WORKFLOW_COST_INVALID", `${field} is not a non-negative count`);
  }
  return safeInteger(value, field);
}

function readWorkflowTokenCounts(
  row: Readonly<Record<string, unknown>>,
  table: "workflow_node_cost" | "workflow_run_spend",
) {
  return {
    tokensIn: storedCount(row.tokens_in, `${table}.tokens_in`),
    tokensOut: storedCount(row.tokens_out, `${table}.tokens_out`),
  };
}

export function readWorkflowSpendTotal(row: Readonly<Record<string, unknown>>): number {
  const { tokensIn, tokensOut } = readWorkflowTokenCounts(row, "workflow_run_spend");
  return safeInteger(tokensIn + tokensOut, "workflow_run_spend.tokens_in + tokens_out");
}

export function readWorkflowCost(
  row: Readonly<Record<string, unknown>>,
  table: "workflow_node_cost" | "workflow_run_spend",
) {
  return {
    ...readWorkflowTokenCounts(row, table),
    cacheRead: storedCount(
      row.cache_read_tokens === null ? 0 : row.cache_read_tokens,
      `${table}.cache_read_tokens`,
    ),
    cacheWrite: storedCount(
      row.cache_write_tokens === null ? 0 : row.cache_write_tokens,
      `${table}.cache_write_tokens`,
    ),
    reasoning: storedCount(
      row.reasoning_tokens === null ? 0 : row.reasoning_tokens,
      `${table}.reasoning_tokens`,
    ),
  };
}
