import { ConversationTurnFailedError } from "../conversation/errors.js";

const MAX_NAMES = 6;
const TOOL_IDENTIFIER = /^[A-Za-z0-9_-]{1,64}$/u;

// A bounded sample of local returns, not a transcript or evidence of success.
// Never interpret a provider payload as progress. Hide non-identifiers entirely
// rather than quoting arbitrary paths, control characters or notice markers.
export function partialToolsNotice(cause: unknown): string {
  if (!(cause instanceof ConversationTurnFailedError) || cause.toolCalls.length === 0) return "";
  const total = cause.toolCalls.length;
  const names = cause.toolCalls
    .slice(0, MAX_NAMES)
    .map(({ name }) => (TOOL_IDENTIFIER.test(name) ? name : "[omitted]"));
  const more = total > MAX_NAMES ? ` (+${String(total - MAX_NAMES)} more)` : "";
  return `${String(total)} tool call(s) returned: ${JSON.stringify(names)}${more}. Return is not proof of success. Verify effects before repeating. `;
}
