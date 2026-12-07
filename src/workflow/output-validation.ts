import { SchemaDefinitionError, validateDraft202012 } from "./json-schema.js";

export const MAX_VALIDATION_RETRIES = 2;

export function isEmptyOutput(value: unknown): boolean {
  return typeof value === "string" && value.trim() === "";
}

export function parseAndValidate(
  output: unknown,
  schema: Readonly<Record<string, unknown>>,
): Readonly<{ ok: boolean; value: unknown; error: string }> {
  let value = output;
  if (typeof output === "string") {
    const text = output.trim();
    const fenced = /^```(?:json)?([\s\S]*)```$/iu.exec(text);
    try {
      value = JSON.parse(fenced?.[1] ?? text);
    } catch {
      return Object.freeze({ ok: false, value: null, error: "the answer is not valid JSON" });
    }
  }
  try {
    const errors = validateDraft202012(value, schema);
    return Object.freeze({ ok: errors.length === 0, value, error: errors.join("; ") });
  } catch (error) {
    const message =
      error instanceof SchemaDefinitionError ? error.message : (error as Error).message;
    return Object.freeze({ ok: false, value: null, error: `schema error: ${message}` });
  }
}

export function correctionPrompt(schema: Readonly<Record<string, unknown>>, error: string): string {
  return `Return valid JSON matching ${JSON.stringify(schema)}. Validation error: ${error}`;
}
