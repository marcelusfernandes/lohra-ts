import { ANTHROPIC_TOOL_DIAGNOSTICS } from "../transports/anthropic.js";
import type { ChildResult } from "./runtime.js";

// Provider failures arrive as "Error code: N - {payload}" (provider-error-message.ts).
// Never quote that payload, even when it fits. Look for a closed vocabulary
// at both ends so a long upstream preamble cannot crowd out a late hint.
// Only static labels leave this boundary, never captures from provider text.
const WINDOW = 4_096;
// Even a one-word failure may be input echoed by the provider. Only
// return exact, public diagnostics from this closed vocabulary.
const DIAGNOSTICS = [
  ...ANTHROPIC_TOOL_DIAGNOSTICS,
  "connection closed",
  "no such workflow child",
  "provider request failed",
  "provider returned tool_calls while tools are disabled",
  "provider returned incomplete tool_calls",
  "unknown error",
  "boom", // Existing short fault contract (workflow-route-faults, #426).
] as const;
const HINTS: readonly [RegExp, string][] = [
  [/\bmax_iterations\b/u, "iteration limit reached"],
  [/\btool_choice\b/iu, "check tool_choice support on this route"],
  [/\bresponse_format\b/iu, "check response_format support on this route"],
  [/\b(?:json_schema|schema)\b/iu, "check the output schema"],
  [/\b(?:context_length_exceeded|context length|context window)\b/iu, "check the context limit"],
  [/\bmax_(?:completion_)?tokens\b/iu, "check the output token limit"],
  [/\b(?:invalid_request_error|bad request)\b/iu, "invalid request"],
];

function statusOf(value: unknown): string {
  if (typeof value === "string") {
    return /^(?:Error code: |HTTP )([1-5]\d{2})\b/u.exec(value)?.[1] ?? "";
  }
  if (value === null || typeof value !== "object") return "";
  const record = value as Readonly<Record<string, unknown>>;
  const status = record.statusCode ?? record.status;
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status < 600
    ? String(status)
    : "";
}

function detailOf(output: unknown): string {
  if (output === null || output === undefined || output === "") return "no detail";
  const status = statusOf(output);
  const source = typeof output === "string" ? output : "";
  const known = DIAGNOSTICS.find((diagnostic) => diagnostic === source);
  if (known !== undefined) return known;
  const sample =
    source.length <= 2 * WINDOW ? source : source.slice(0, WINDOW) + " " + source.slice(-WINDOW);
  const hint = HINTS.find(([pattern]) => pattern.test(sample))?.[1];
  const marker = source.length > 200 ? "[truncated, details omitted]" : "[details omitted]";
  return [status === "" ? "" : `HTTP ${status}`, hint, marker].filter(Boolean).join(" ");
}

/** Shared by the initial collect and schema re-collect. This changes only
 * the operator's fault text. Routing, accounting and audit stay upstream. */
export function leafFailure(nodeId: string, result: ChildResult): string {
  const kind =
    result.errorKind === null || result.errorKind === undefined ? "" : ` (${result.errorKind})`;
  return `${nodeId}: leaf ${result.status}${kind}: ${detailOf(result.output)}`;
}
