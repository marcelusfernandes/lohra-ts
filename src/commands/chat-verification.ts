import { isAbsolute, sep } from "node:path";
import { lstatSync } from "node:fs";
import type { AuxEnvelopeExtra } from "../conversation/envelope.js";
import { ConversationError } from "../conversation/errors.js";
import type { ExecutedToolCall } from "../conversation/types.js";
import { jsonFloat } from "../serialization/json-numbers.js";
import { toolError } from "../tools/envelope.js";
import { checkedDestination, type CheckedDestination } from "../tools/filesystem.js";
import type { ToolArguments } from "../tools/types.js";
import type { NormalizedResponse, ToolCall, Usage } from "../transports/index.js";
import {
  prepareDeliveryChecks,
  verifyDeliveryChecks,
  type PreparedDeliveryChecks,
} from "../workflow/delivery-checks.js";
import {
  digest,
  maxBytes,
  readBoundedFile,
  sameTarget,
  type FileReceipt,
} from "./chat-recovery-file.js";

import { CommandVerification } from "./chat-command-verification.js";

export type Verification = ChatVerification | CommandVerification;

const limit = 3;
const missingWrite = "CHAT_VERIFY_MISSING_WRITE";

// Turn overlay only. Never use the contract as a source of instructions or
// disclose its destination, inputs, checks or expected digest to the model.
export const fileDeliveryAdvice =
  "Lohra file verification for this turn: Use read_file to inspect input files first. If required inputs are missing, report what is needed instead of guessing. " +
  "Deliver the exact relative path requested by the user with write_file in a separate call. Never write that destination through terminal. " +
  `If a proposal is rejected, you may read the source again and correct only that file (up to ${String(limit)} proposals total).`;

type Criteria =
  { mode: "sha256"; expected: string } | { mode: "checks"; plan: PreparedDeliveryChecks };
type Proof = "write_file" | "reconciled";
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Node 22 exposes the original numeric token to the reviver. A fractional
// value such as 69.00000000000000001 can round to the expected safe integer.
// Keep its float identity for #1174 instead of promoting it to an integer.
// Exact decimals (69.0, 6.90e1) and unrelated fields remain usable.
function preserveFractions(_key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return value;
  if (!context?.source) throw new Error("CHAT_VERIFY_NUMBER_SOURCE");
  const [mantissa = "", exponent = "0"] = context.source.split(/[eE]/u);
  const point = mantissa.indexOf(".");
  const fractional = (point < 0 ? 0 : mantissa.length - point - 1) - Number(exponent);
  if (fractional > 0 && /[1-9]/u.test(mantissa.replace(".", "").slice(-fractional)))
    return jsonFloat(value);
  return value;
}

// JSON.parse supplies the grammar. Scan only complete quoted strings and
// delimiters so duplicate keys (including escape spellings) cannot hide facts.
function json(bytes: Buffer): unknown {
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const value: unknown = JSON.parse(raw, preserveFractions);
  const stack: Set<string>[] = [];
  for (const token of raw.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}[\]]/gu)) {
    const text = token[0];
    if (text === "{" || text === "[") {
      if (stack.length >= 64) throw new Error("CHAT_VERIFY_DEPTH");
      stack.push(new Set());
    } else if (text === "}" || text === "]") stack.pop();
    else if (token[1]) {
      const key = JSON.parse(text.slice(0, -token[1].length)) as string;
      const seen = stack.at(-1);
      if (!seen || seen.has(key)) throw new Error("CHAT_VERIFY_DUPLICATE_KEY");
      seen.add(key);
    }
  }
  return value;
}

function criteria(raw: Record<string, unknown>): Criteria {
  const keys = Object.keys(raw);
  if (keys.length === 2 && typeof raw.sha256 === "string" && /^[a-fA-F0-9]{64}$/u.test(raw.sha256))
    return { mode: "sha256", expected: raw.sha256.toLowerCase() };
  if (keys.length === 3 && object(raw.args)) {
    const plan = prepareDeliveryChecks(raw.checks, raw.args, (node) => node === "result");
    if (plan) return { mode: "checks", plan };
  }
  throw new Error("CHAT_VERIFY_INVALID_CRITERIA");
}

// The digest and inode always belong to the entire caller-owned file, even
// when the individual rules are nested inside a composed contract.
export function verificationSource(cwd: string, source: string) {
  if (!source || source.length > 4096) throw new Error("CHAT_VERIFY_SOURCE");
  const path = isAbsolute(source) ? source : cwd + sep + source;
  const contract = lstatSync(path, { bigint: true });
  const { bytes, receipt } = readBoundedFile(path);
  return { path, contract, receipt, data: json(bytes) };
}

export function prepareVerification(
  cwd: string,
  { path, contract, receipt }: ReturnType<typeof verificationSource>,
  data: unknown,
  FileVerifier: typeof ChatVerification = ChatVerification,
): Verification {
  if (object(data) && Object.hasOwn(data, "command"))
    return new CommandVerification(cwd, data, contract);
  if (!object(data) || typeof data.artifact !== "string") throw new Error("CHAT_VERIFY_ARTIFACT");
  const destination = checkedDestination(cwd, data.artifact);
  if (destination.previous?.dev === contract.dev && destination.previous.ino === contract.ino)
    throw new Error("CHAT_VERIFY_OVERLAP");
  const { reread, ...rules } = data;
  if (reread !== undefined && reread !== true) throw new Error("CHAT_VERIFY_REREAD");
  return new FileVerifier(destination, criteria(rules), receipt.digest, reread === true, path);
}

export function loadVerification(cwd: string, source: string): Verification {
  try {
    const input = verificationSource(cwd, source);
    return prepareVerification(cwd, input, input.data);
  } catch (cause) {
    throw new Error("CHAT_VERIFY_INVALID_CONTRACT", { cause });
  }
}

// The runtime passes the measured progress before another provider call or
// commit. Preserve completed tool results without recording a false success.
export class VerificationFailure extends ConversationError {
  constructor(
    error: string,
    sessionId: string,
    apiCalls: number,
    readonly usageTotal: Usage | null,
    readonly toolCalls: readonly ExecutedToolCall[],
  ) {
    super(error, error, { sessionId, apiCalls });
  }
}

export class ChatVerification {
  readonly kind = "file";
  private attempts = 0;
  private conflict = false;
  private writing = false;
  // One identity per verified read, even when two reads saw the same bytes.
  // Only the original verified/pending projection reaches the simple receipt.
  protected reread: symbol | null = null;
  private exhausted = false;

  get canDispatch(): boolean {
    return !this.exhausted;
  }
  private proof: Proof | null = null;
  private receipt: FileReceipt | null = null;
  private lastError = missingWrite;
  private answered = false;
  private refused = false;

  // A filtered or empty response may also reach the runtime's final check.
  // Neither is evidence of a normal end to a turn that lacks only the file.
  observeResponse(response: NormalizedResponse): void {
    this.refused ||= response.finishReason === "content_filter";
    this.answered = response.finishReason === "stop" && Boolean(response.content?.trim());
  }

  canRetainRequest(failure: VerificationFailure): boolean {
    return !this.refused && this.answered && failure.code === missingWrite;
  }

  constructor(
    readonly destination: CheckedDestination,
    private readonly criteria: Criteria,
    readonly contractDigest: string,
    readonly requiresReread: boolean,
    private readonly source: string,
  ) {}

  // Called on the whole response, before any parallel dispatch. In particular,
  // a terminal requested BEFORE write_file in the same batch must not slip by.
  batch(effects: readonly ToolCall[]): void {
    this.writing = effects.some((call) => call.name === "write_file");
    this.conflict = effects.length > 1 && this.writing;
    // A sibling in this response can finish before or after the write. Neither
    // its completion order nor a suppressed proposal proves a later read.
    if (this.writing) this.reread = null;
  }

  // Only an executed local read can discharge the obligation. The filesystem
  // check alone proves the artifact, not what read_file actually returned.
  observeRead(args: ToolArguments, result: string): void {
    if (
      !this.requiresReread ||
      this.writing ||
      !this.receipt ||
      !sameTarget(this.receipt, this.destination.cwd, args)
    )
      return;
    const response: unknown = JSON.parse(result);
    if (
      !object(response) ||
      response.ok !== true ||
      response.path !== args.path ||
      response.truncated !== false ||
      Object.hasOwn(response, "error") ||
      Object.hasOwn(response, "suppressed") ||
      typeof response.data !== "string" ||
      (response.utf8_bom !== undefined && response.utf8_bom !== true)
    )
      return;
    // read_file strips exactly one UTF-8 signature and reports it separately.
    const text = (response.utf8_bom === true ? "\uFEFF" : "") + response.data;
    if (digest(text) === this.receipt.digest && this.checkFile() === null) this.reread = Symbol();
  }

  private mismatch(bytes: Buffer): string | null {
    if (this.criteria.mode === "sha256")
      return digest(bytes) === this.criteria.expected ? null : "SHA-256 mismatch";
    let result: unknown;
    try {
      result = json(bytes);
    } catch {
      return "invalid JSON";
    }
    return verifyDeliveryChecks(this.criteria.plan, { result });
  }

  // Only calls that pass this check reach the durable reservation and tool.
  // Local queries bypass this method and remain available for corrections.
  beforeEffect(name: string, args: ToolArguments): string | null {
    if (name !== "write_file") {
      return this.attempts || this.conflict ? toolError("CHAT_VERIFY_ONLY_TARGET") : null;
    }
    if (this.receipt || this.attempts >= limit) return toolError("CHAT_VERIFY_CLOSED");
    this.attempts++;
    let reason: string | null;
    if (this.conflict) reason = "submit write_file separately";
    else if (args.path !== this.destination.path) reason = "wrong destination";
    else if (typeof args.content !== "string" || Buffer.byteLength(args.content) > maxBytes)
      reason = "expected text up to 1 MiB";
    else reason = this.mismatch(Buffer.from(args.content));
    if (!reason) return null;
    this.exhausted = this.attempts >= limit;
    this.lastError = "CHAT_VERIFY_REJECTED: " + reason;
    return toolError(
      this.lastError +
        (this.attempts < limit
          ? ". Not written. Check the source and correct only the declared file with write_file."
          : ". Not written. Attempt limit reached."),
    );
  }

  record(receipt: FileReceipt | null, proof: Proof): void {
    this.reread = null;
    this.receipt = receipt;
    if (receipt) this.proof = proof;
    else this.lastError = "CHAT_VERIFY_WRITE_FAILED";
  }

  check(phase: "tools" | "final"): string | null {
    if (!this.receipt)
      return phase === "final" ||
        this.attempts >= limit ||
        this.lastError === "CHAT_VERIFY_WRITE_FAILED"
        ? this.lastError
        : null;
    if (phase === "tools") return null;
    return (
      this.checkFile() ??
      (this.requiresReread && !this.reread ? "CHAT_VERIFY_MISSING_REREAD" : null)
    );
  }

  // At open, the read-only turn still has to perform the requested read.
  checkFile(): string | null {
    if (!this.receipt) return this.lastError;
    const { cwd, path } = this.destination;
    if (!sameTarget(this.receipt, cwd, { path })) return "CHAT_VERIFY_WRONG_TARGET";
    try {
      if (
        this.requiresReread &&
        readBoundedFile(this.source).receipt.digest !== this.contractDigest
      )
        return "CHAT_VERIFY_RECOVERY_MISMATCH";
      checkedDestination(cwd, path);
      const { bytes, receipt } = readBoundedFile(this.receipt.target);
      if (receipt.identity !== this.receipt.identity || receipt.digest !== this.receipt.digest)
        return "CHAT_VERIFY_FILE_CHANGED";
      const error = this.mismatch(bytes);
      return error ? "CHAT_VERIFY_MISMATCH: " + error : null;
    } catch {
      return "CHAT_VERIFY_UNREADABLE";
    }
  }

  extra(success: boolean): AuxEnvelopeExtra {
    return {
      delivery: {
        status: success ? "validated" : "failed",
        receipt: {
          mode: this.criteria.mode,
          checks: this.criteria.mode === "checks" ? this.criteria.plan.length : 1,
          attempts: this.attempts,
          proof: this.proof,
          ...(this.requiresReread ? { reread: this.reread ? "verified" : "pending" } : {}),
        },
      },
    };
  }
}
