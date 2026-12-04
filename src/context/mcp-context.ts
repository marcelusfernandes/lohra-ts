import {
  parseJsonPreservingNumbers,
  stringifyJsonPreservingNumbers as encode,
} from "../serialization/json-numbers.js";

type Message = Readonly<Record<string, unknown>>;

/** Includes the JSON envelope, the omission marker and all string escapes. */
export const MCP_RESULT_MAX_BYTES = 8192;

function isObject(value: unknown): value is Message {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Text is embedded in an envelope string. Subtract its two surrounding quotes.
function escapedBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text)) - 2;
}

function textPrefix(text: string, budget: number): string {
  let end = 0;
  for (const point of text) {
    budget -= escapedBytes(point);
    if (budget < 0) break;
    end += point.length;
  }
  return text.slice(0, end);
}

function sampleList(items: readonly unknown[], budget: number): string | undefined {
  const rows: string[] = [];
  let remaining = budget - 2; // brackets
  for (const item of items) {
    const row = encode(item);
    remaining -= escapedBytes(row) + (rows.length > 0 ? 1 : 0);
    if (remaining < 0) break;
    rows.push(row);
  }
  if (rows.length === 0 && items.length > 0) {
    // One record can itself exceed the cap. Keep its identifying fields
    // without recursively descending into more collections.
    const first = items[0];
    const partial = isObject(first) ? sampleObject(first, budget - 2, false) : undefined;
    if (partial === undefined) return undefined;
    rows.push(partial);
  }
  return "[" + rows.join(",") + "]";
}

// Read metadata first even if it follows a very large list in the source.
// Names belong to the remote server. Only complete fields are retained.
function sampleObject(data: Message, budget: number, includeLists = true): string | undefined {
  const fields: string[] = [];
  const lists: [string, readonly unknown[]][] = [];
  let remaining = budget - 2; // braces
  for (const [key, value] of Object.entries(data)) {
    if (Array.isArray(value)) {
      if (includeLists) lists.push([key, value]);
      continue;
    }
    const field = encode(key) + ":" + encode(value);
    const cost = escapedBytes(field) + (fields.length > 0 ? 1 : 0);
    if (cost > remaining) continue;
    fields.push(field);
    remaining -= cost;
  }
  for (const [key, items] of lists) {
    const head = encode(key) + ":";
    const space = remaining - escapedBytes(head) - (fields.length > 0 ? 1 : 0);
    if (space < 2) continue;
    const list = sampleList(items, space);
    if (list === undefined) continue;
    fields.push(head + list);
    remaining = space - escapedBytes(list);
  }
  return fields.length > 0 ? "{" + fields.join(",") + "}" : undefined;
}

function preview(text: string, budget: number): string {
  if (/^\s*[[{]/u.test(text)) {
    try {
      const data = parseJsonPreservingNumbers(text);
      const sample = Array.isArray(data)
        ? sampleList(data, budget)
        : isObject(data)
          ? sampleObject(data, budget)
          : undefined;
      if (sample !== undefined) return sample;
    } catch (error) {
      // MCP text may include prose, excessive nesting or a number that
      // cannot be re-encoded. Retain its marked prefix without changing it.
      const nonFinite =
        error instanceof TypeError &&
        error.message.startsWith("Cannot serialize non-finite number");
      if (!(error instanceof SyntaxError || error instanceof RangeError || nonFinite)) throw error;
    }
  }
  return textPrefix(text, budget);
}

function projectContent(original: string, bytes: number): string {
  let envelope: unknown;
  try {
    envelope = JSON.parse(original);
  } catch (error) {
    // Legacy plain text has no status to infer. Still bound it and mark its origin.
    if (!(error instanceof SyntaxError)) throw error;
  }
  const raw = isObject(envelope) ? envelope : {};
  const failed = typeof raw.error === "string";
  const payload = failed ? raw.error : raw.content;
  const status = !failed && raw.ok === true ? { ok: true } : {};
  const render = (text: string) =>
    JSON.stringify({
      ...status,
      [failed ? "error" : "content"]: text,
      untrusted: true,
      truncated: true,
      original_bytes: bytes,
    });
  const budget = MCP_RESULT_MAX_BYTES - Buffer.byteLength(render(""));
  return render(preview(typeof payload === "string" ? payload : original, budget));
}

/** One projection for provider adapters, preflight and the summary transcript.
 * Persisted tool rows can lack a name. Only the current assistant's batch can
 * supply it, since call IDs may recur later in the conversation. */
export function projectMcpResults(messages: readonly Message[]): readonly Message[] {
  const mcpCalls = new Set<string>();
  return messages.map((message) => {
    if (message.role !== "tool") {
      mcpCalls.clear();
      if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          if (!isObject(call) || typeof call.id !== "string" || !isObject(call.function)) continue;
          const name = call.function.name;
          if (typeof name === "string" && name.startsWith("mcp_")) mcpCalls.add(call.id);
        }
      }
      return message;
    }
    const mcp =
      typeof message.name === "string" && message.name.length > 0
        ? message.name.startsWith("mcp_")
        : typeof message.tool_call_id === "string" && mcpCalls.has(message.tool_call_id);
    if (!mcp || typeof message.content !== "string") return message;
    const bytes = Buffer.byteLength(message.content);
    if (bytes <= MCP_RESULT_MAX_BYTES) return message;
    return { ...message, content: projectContent(message.content, bytes) };
  });
}
