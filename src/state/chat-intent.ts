import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";

import {
  parseJsonPreservingNumbers,
  stringifyJsonPreservingNumbers,
} from "../serialization/json-numbers.js";

export interface ChatWriteRequest {
  readonly cwd: string;
  readonly request: string;
  readonly contractDigest: string | null;
  readonly obligations: readonly ["write_file"] | readonly ["write_file", "read_file"];
}

export interface ChatWriteIntent extends Omit<ChatWriteRequest, "cwd"> {
  readonly version: 1;
  readonly sessionId: string;
  readonly pending: string;
  readonly root: string;
  readonly rootIdentity: string;
  readonly createdAtMs: number;
}

export type ChatIntentState =
  | { readonly status: "pending"; readonly intent: ChatWriteIntent }
  | { readonly status: "absent" | "expired" | "committed" };

const lifetimeMs = 24 * 60 * 60 * 1000;
const digest = /^[a-f0-9]{64}$/u;
const identifier = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
export const maxIntentBytes = 128 * 1024;
export const committed = '{"version":1,"status":"committed"}';
export const expired = '{"version":1,"status":"expired"}';

export function chatIntentDeadline(intent: ChatWriteIntent): number {
  return intent.createdAtMs + lifetimeMs;
}

function invalid(): never {
  throw new Error("CHAT_EFFECT_INTENT_INVALID");
}

function text(value: string, limit: number): boolean {
  return (
    typeof value === "string" &&
    value.length <= limit &&
    Buffer.byteLength(value) <= limit &&
    Boolean(value.trim()) &&
    !value.includes("\0") &&
    !/[\ud800-\udfff]/u.test(value)
  );
}

// Persist the physical path and directory identity. Even a directory recreated
// at the same path must be distinguished by the recovery caller.
export function chatWriteRoot(cwd: string): Pick<ChatWriteIntent, "root" | "rootIdentity"> {
  try {
    if (!text(cwd, 4096) || !isAbsolute(cwd)) invalid();
    const root = realpathSync.native(cwd);
    const dir = statSync(root, { bigint: true });
    if (!text(root, 4096) || !dir.isDirectory()) invalid();
    const rootIdentity = createHash("sha256")
      .update([root, dir.dev, dir.ino].join("\0"))
      .digest("hex");
    return { root, rootIdentity };
  } catch {
    // A native filesystem error includes its private path.
    return invalid();
  }
}

// Project onto plain, bounded fields. Never serialize caller-owned objects or
// arrays (e.g. extra prompt fields or a custom toJSON).
function validate(value: unknown, session: string, id: string): ChatWriteIntent {
  if (!value || typeof value !== "object") invalid();
  const {
    version,
    sessionId,
    pending,
    root,
    rootIdentity,
    createdAtMs,
    request,
    contractDigest,
    obligations,
  } = value as Record<string, unknown>;
  if (
    version !== 1 ||
    sessionId !== session ||
    pending !== id ||
    session === id ||
    typeof session !== "string" ||
    typeof id !== "string" ||
    !identifier.test(session) ||
    !identifier.test(id) ||
    typeof createdAtMs !== "number" ||
    !Number.isSafeInteger(createdAtMs) ||
    createdAtMs < 0 ||
    !Number.isSafeInteger(createdAtMs + lifetimeMs) ||
    typeof root !== "string" ||
    !text(root, 4096) ||
    !isAbsolute(root) ||
    normalize(root) !== root ||
    typeof rootIdentity !== "string" ||
    !digest.test(rootIdentity) ||
    typeof request !== "string" ||
    !text(request, 16384) ||
    !(
      contractDigest === null ||
      (typeof contractDigest === "string" && digest.test(contractDigest))
    ) ||
    !Array.isArray(obligations) ||
    obligations[0] !== "write_file" ||
    !(obligations.length === 1 || (obligations.length === 2 && obligations[1] === "read_file"))
  )
    invalid();
  return {
    version,
    sessionId,
    pending,
    root,
    rootIdentity,
    createdAtMs,
    request,
    contractDigest,
    obligations: obligations.length === 1 ? ["write_file"] : ["write_file", "read_file"],
  };
}

export function prepareIntent(session: string, id: string, input: ChatWriteRequest) {
  try {
    const keys = ["cwd", "request", "contractDigest", "obligations"];
    if (
      Object.keys(input).length !== keys.length ||
      !keys.every((key) => Object.hasOwn(input, key))
    )
      invalid();
    const { cwd, request, contractDigest, obligations } = input;
    const intent = validate(
      {
        version: 1,
        sessionId: session,
        pending: id,
        ...chatWriteRoot(cwd),
        createdAtMs: Date.now(),
        request,
        contractDigest,
        obligations,
      },
      session,
      id,
    );
    const raw = stringifyJsonPreservingNumbers(intent);
    if (Buffer.byteLength(raw) > maxIntentBytes) invalid();
    return { raw, expires: chatIntentDeadline(intent) };
  } catch {
    return invalid();
  }
}

export function decodeIntent(
  session: string,
  id: string,
  bytes: unknown,
  expires: unknown,
): ChatIntentState {
  if (expires === null && bytes === null) return { status: "absent" };
  if (!Buffer.isBuffer(bytes) || bytes.length > maxIntentBytes) invalid();
  try {
    const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (expires === null && raw === expired) return { status: "expired" };
    if (expires === null && raw === committed) return { status: "committed" };
    const intent = validate(parseJsonPreservingNumbers(raw), session, id);
    // Compare the canonical form to also reject duplicate and unknown keys.
    if (
      raw !== stringifyJsonPreservingNumbers(intent) ||
      expires !== BigInt(chatIntentDeadline(intent)) ||
      intent.createdAtMs > Date.now()
    )
      invalid();
    return { status: "pending", intent };
  } catch {
    // Parsing errors must never carry excerpts of the request into diagnostics.
    return invalid();
  }
}
