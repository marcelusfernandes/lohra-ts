import type { ExecutedToolCall } from "./types.js";

const workflowTools = new Set([
  "run_workflow",
  "workflow_status",
  "workflow_pause",
  "workflow_cancel",
]);
const maxResultBytes = 1024 * 1024;
const maxTurnBytes = 16 * maxResultBytes;
const maxResults = 4096;

function root(raw: string): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function field(value: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

// Classify one returned envelope, never its payload or the model's assessment.
// Failure categories are exclusive, even if a workflow also failed its contract.
function signal(name: string, value: Record<string, unknown>) {
  if (typeof field(value, "error") === "string" || field(value, "ok") === false)
    return "tool_errors";
  if (name === "terminal") {
    const exit = field(value, "exit_code");
    if (Number.isSafeInteger(exit) && exit !== 0) return "terminal_nonzero";
  }
  if (workflowTools.has(name)) {
    const status = field(value, "status");
    const delivery = field(value, "delivery_status");
    if (
      status === "failed" ||
      status === "degraded" ||
      status === "cancelled" ||
      delivery === "failed"
    )
      return "workflow_failures";
    if (status === "complete" && delivery === "validated") return "workflow_validated";
  }
  return null;
}

export function deliverySignals(calls: readonly Pick<ExecutedToolCall, "name" | "result">[]) {
  const counts = {
    tool_results: calls.length,
    failed_results: 0,
    tool_errors: 0,
    terminal_nonzero: 0,
    workflow_failures: 0,
    workflow_validated: 0,
    unassessed: calls.length,
  };
  let remaining = maxTurnBytes;
  for (const { name, result } of calls.slice(0, maxResults)) {
    // Length is a cheap lower bound for UTF-8. Never parse a truncated prefix.
    const limit = Math.min(maxResultBytes, remaining);
    if (result.length > limit) continue;
    const bytes = Buffer.byteLength(result);
    if (bytes > limit) continue;
    remaining -= bytes;
    const value = root(result);
    if (!value) continue;
    counts.unassessed--;
    const category = signal(name, value);
    if (category) {
      counts[category]++;
      if (category !== "workflow_validated") counts.failed_results++;
    }
  }
  return Object.freeze(counts);
}
