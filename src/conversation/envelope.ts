import { jsonFloat, stringifyJsonPreservingNumbers } from "../serialization/json-numbers.js";
import type { CostEstimate } from "../pricing/index.js";
import type { ResponseTooLargeError } from "../transports/errors.js";
import type { ToolCall, Usage } from "../transports/index.js";
import type { deliverySignals } from "./delivery-signals.js";
import type { CorrectionDecision } from "./correction.js";
import { addUsage, reportIncompleteUsage } from "./usage.js";
import type {
  CompactionSummary,
  ConversationTurnResult,
  ExecutedToolCall,
  SessionNotice,
  SessionSummary,
} from "./types.js";

/** Issue #587: `aux_calls`/usage folded into a turn's envelope from OUTSIDE
 * `ConversationTurnResult` -- `options.summarize` stays opaque (no usage
 * channel on the runtime itself), so chat.ts/dashboard.ts read an
 * `AuxTelemetry` (`src/agent/auxiliary.ts`) after `runTurn` and pass its totals
 * here. Absent/`auxCalls` `0` means byte-identical to every pre-#587
 * envelope -- no key added at all (same convention as `compaction`). */
export interface AuxEnvelopeExtra {
  readonly auxCalls?: number;
  readonly auxUsage?: Usage | null;
  readonly sessionNotices?: readonly SessionNotice[];
  readonly correction?: CorrectionDecision;
  readonly deliverySignals?: ReturnType<typeof deliverySignals>;
  readonly delivery?: {
    readonly status: "validated" | "failed" | "blocked" | "partial" | "unverified";
    readonly receipt?: Readonly<Record<string, unknown>>;
    readonly error?: string;
  };
  readonly recovery?:
    { readonly status: "pending"; readonly id: string } | { readonly status: "reconciled" };
}

// Issue #252: only present when a compaction actually ran this turn --
// absent (never a `null` key) otherwise, so every existing envelope
// fixture that never passes `compaction` keeps its exact key count
// (tests/conversation-envelope.test.ts's Object.keys(...).toHaveLength
// assertions stay unchanged).
function compaction(value: CompactionSummary): Readonly<Record<string, unknown>> {
  return {
    summarized_count: value.summarizedCount,
    kept_count: value.keptCount,
    estimate_before: value.estimateBefore,
    estimate_after: value.estimateAfter,
  };
}

function usage(value: Usage | null): Readonly<Record<string, unknown>> | null {
  if (value === null) return null;
  return {
    input_tokens: value.inputTokens,
    output_tokens: value.outputTokens,
    ...(value.cacheReadTokens ? { cache_read_tokens: value.cacheReadTokens } : {}),
    ...(value.cacheWriteTokens ? { cache_write_tokens: value.cacheWriteTokens } : {}),
    ...(value.reasoningTokens ? { reasoning_tokens: value.reasoningTokens } : {}),
  };
}

function cost(value: CostEstimate | null): Readonly<Record<string, unknown>> | null {
  if (value === null) return null;
  return {
    usd: jsonFloat(Math.round(value.usd * 1_000_000) / 1_000_000),
    gross_usd: jsonFloat(Math.round(value.grossUsd * 1_000_000) / 1_000_000),
    saved_usd: jsonFloat(Math.round(value.savedUsd * 1_000_000) / 1_000_000),
    basis: value.basis,
    ...(value.source === undefined ? {} : { source: value.source }),
    ...(value.note === undefined ? {} : { note: value.note }),
  };
}

function session(value: SessionSummary): Readonly<Record<string, unknown>> {
  const result: Record<string, unknown> = {
    input_tokens: value.inputTokens,
    output_tokens: value.outputTokens,
    cache_read_tokens: value.cacheReadTokens,
    cache_write_tokens: value.cacheWriteTokens,
    reasoning_tokens: value.reasoningTokens,
    api_call_count: value.apiCallCount,
    priced_call_count: value.pricedCallCount ?? 0,
  };
  if (value.actualCostUsd !== null) {
    result.cost = {
      usd: jsonFloat(Math.round(value.actualCostUsd * 1_000_000) / 1_000_000),
      gross_usd: jsonFloat(
        Math.round((value.estimatedCostUsd ?? value.actualCostUsd) * 1_000_000) / 1_000_000,
      ),
      ...((value.pricedCallCount ?? 0) < value.apiCallCount ? { partial: true } : {}),
    };
  }
  return result;
}

function toolCalls(calls: readonly ToolCall[]): readonly Readonly<Record<string, unknown>>[] {
  return calls.map((call) => ({
    id: call.id,
    name: call.name,
    arguments: call.arguments,
    result: null,
  }));
}

function executedToolCalls(
  calls: readonly ExecutedToolCall[],
): readonly Readonly<Record<string, unknown>>[] {
  return calls.map((call) => ({
    id: call.id,
    name: call.name,
    arguments: call.arguments,
    result: call.result,
  }));
}

// A committed turn can still end with an incomplete answer. Keep the full
// turn envelope so clients can resume without replaying its tools.
export function terminalResponseError(result: ConversationTurnResult): string | null {
  return result.response.finishReason === "length"
    ? "response truncated at the token limit (length)"
    : null;
}

// Only the CLI chat opts into signals. Existing callers without delivery
// options keep the exact keys and insertion order of their envelopes.
function deliveryFields(extra: AuxEnvelopeExtra | undefined, error: unknown) {
  if (!extra?.delivery && !extra?.deliverySignals) return {};
  // A completed turn can leave an obligation open and a protected effect.
  const failed =
    error !== null ||
    (extra.recovery?.status === "pending" && extra.delivery?.receipt?.mode !== "obligations");
  return {
    delivery_status: failed ? "failed" : (extra.delivery?.status ?? "unverified"),
    ...(extra.delivery?.receipt ? { receipt: extra.delivery.receipt } : {}),
    ...(extra.deliverySignals ? { delivery_signals: extra.deliverySignals } : {}),
    ...(extra.correction ? { correction: extra.correction } : {}),
  };
}

export function successEnvelope(result: ConversationTurnResult, extra?: AuxEnvelopeExtra): string {
  const error = terminalResponseError(result) ?? extra?.delivery?.error ?? null;
  const auxCalls = extra?.auxCalls ?? 0;
  const value: Record<string, unknown> = {
    session_id: result.sessionId,
    model: result.model,
    temperature: result.temperature === null ? null : jsonFloat(result.temperature),
    input: result.input,
    output: result.response.content,
    reasoning: result.response.reasoning,
    tool_calls:
      (result.toolCalls?.length ?? 0) > 0
        ? executedToolCalls(result.toolCalls ?? [])
        : toolCalls(result.response.toolCalls),
    usage: usage(result.response.usage),
    usage_total: usage(addUsage(result.usageTotal, extra?.auxUsage ?? null)),
    cost: cost(result.cost),
    stop_reason: result.response.finishReason,
    completed: error === null,
    error,
    api_calls: result.apiCalls,
  };
  if (result.sessionSummary !== null) value.session = session(result.sessionSummary);
  if (result.compaction !== undefined && result.compaction !== null) {
    value.compaction = compaction(result.compaction);
  }
  // Issue #587 AC: additive, at the very end -- byte-compatible for any
  // reader that doesn't know the key (existing keys keep their exact order).
  if (auxCalls > 0) value.aux_calls = auxCalls;
  if (extra?.recovery) value.recovery = extra.recovery;
  Object.assign(value, deliveryFields(extra, value.error));
  if ((extra?.sessionNotices?.length ?? 0) > 0) value.session_notices = extra?.sessionNotices;
  return `${stringifyJsonPreservingNumbers(value, 2)}\n`;
}

export function errorEnvelope(
  input: {
    readonly sessionId: string;
    readonly model: string | null;
    readonly prompt: string;
    readonly error: string;
    readonly apiCalls: number;
    readonly usage?: Usage | null;
    readonly usageTotal?: Usage | null;
    readonly cost?: CostEstimate | null;
    readonly sessionSummary?: SessionSummary | null;
    readonly stopReason?: string | null;
    readonly toolCalls?: readonly ExecutedToolCall[];
    readonly responseTooLarge?: ResponseTooLargeError;
  },
  // Issue #650 (item 13, veredito da PR #625, non_blocking 2 "gasto órfão no
  // caminho de erro"): mesmo `extra` aditivo que `successEnvelope` já tinha
  // desde a #587 — absent/`auxCalls` `0` fica byte-idêntico a antes desta
  // issue (nenhuma chave nova, mesma contagem de `Object.keys`).
  extra?: AuxEnvelopeExtra,
): string {
  const auxCalls = extra?.auxCalls ?? 0;
  const total = input.usageTotal ?? input.usage ?? null;
  const totalFields = usage(addUsage(total, extra?.auxUsage ?? null));
  const value: Record<string, unknown> = {
    session_id: input.sessionId,
    model: input.model,
    temperature: null,
    input: input.prompt,
    output: null,
    reasoning: null,
    tool_calls: executedToolCalls(input.toolCalls ?? []),
    usage: usage(input.usage ?? null),
    usage_total:
      total !== null && reportIncompleteUsage in total
        ? { ...totalFields, incomplete: true }
        : totalFields,
    cost: cost(input.cost ?? null),
    stop_reason: input.stopReason ?? null,
    completed: false,
    error: input.error,
    api_calls: input.apiCalls,
  };
  if (input.sessionSummary !== undefined && input.sessionSummary !== null)
    value.session = session(input.sessionSummary);
  // Issue #650 AC: additive, at the very end -- same convention as
  // successEnvelope (issue #587) -- byte-compatible for any reader that
  // doesn't know the key.
  if (auxCalls > 0) value.aux_calls = auxCalls;
  if (extra?.recovery) value.recovery = extra.recovery;
  Object.assign(value, deliveryFields(extra, value.error));
  if ((extra?.sessionNotices?.length ?? 0) > 0) value.session_notices = extra?.sessionNotices;
  const cutoff = input.responseTooLarge;
  if (cutoff !== undefined) {
    // Only these four fields are safe to include, never the error or its cause.
    value.transport_diagnostic = {
      code: cutoff.code,
      phase: cutoff.phase,
      limit_bytes: cutoff.limitBytes,
      observed_bytes_at_least: cutoff.observedBytesAtLeast,
    };
  }
  return `${stringifyJsonPreservingNumbers(value, 2)}\n`;
}
