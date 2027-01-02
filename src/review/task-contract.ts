import { types } from "node:util";
import type { authorizeCandidate } from "./candidate-comparison.js";
import type { ComparisonOptions } from "./candidate-comparison.js";

export interface TaskAuthorization {
  readonly request: string;
  readonly path: string;
  readonly node: string;
  readonly runId: string;
  readonly checksum: string;
  readonly reference: string;
  readonly comparison: ComparisonOptions;
  readonly readRun: () => Readonly<Record<string, unknown>> | null;
  readonly effects: () => "settled" | "pending" | "uncertain";
  readonly timeoutMs: number;
}

export interface Line {
  readonly line: number;
  readonly text: string;
}

export interface TaskReviewView {
  readonly version: string;
  readonly request: string;
  readonly path: string;
  readonly before: readonly Line[];
  readonly after: readonly Line[];
  readonly observation: { readonly id: string; readonly changed: boolean };
}

export type TaskReviewer = (view: TaskReviewView, signal: AbortSignal) => unknown;

export type Comparison = Awaited<ReturnType<typeof authorizeCandidate>>;
export type Proof = Awaited<ReturnType<Comparison["run"]>>;

export interface TaskReviewResult {
  readonly version: string | null;
  readonly verdict: Proof["verdict"] | null;
  readonly mandatory: "passed" | "failed" | "unverified";
  readonly opinion: "approve" | "finding" | "insufficient" | null;
  readonly finding: "reproduced" | "hypothesis" | "none" | "insufficient";
  readonly reason:
    | "authorization"
    | "delivery"
    | "effect"
    | "material"
    | "proof"
    | "stale"
    | "invalid"
    | "reviewer"
    | "timeout"
    | "cancelled"
    | "used"
    | "cleanup"
    | null;
  readonly cleanupFailed: boolean;
}

export class ReviewRefusal extends Error {
  constructor(readonly reason: NonNullable<TaskReviewResult["reason"]>) {
    super(reason);
  }
}

export function deny(reason: NonNullable<TaskReviewResult["reason"]>): never {
  throw new ReviewRefusal(reason);
}

// Só dados próprios e enumeráveis. Ler a forma não pode executar o parecer.
export function record(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): value is Readonly<Record<string, unknown>> {
  if (
    !value ||
    typeof value !== "object" ||
    types.isProxy(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    return false;
  return (
    required.every((k) => Object.hasOwn(value, k)) &&
    Reflect.ownKeys(value).every((key) => {
      if (typeof key !== "string" || (!required.includes(key) && !optional.includes(key)))
        return false;
      const d = Object.getOwnPropertyDescriptor(value, key);
      return d?.enumerable === true && Object.hasOwn(d, "value");
    })
  );
}

export function text(value: unknown, limit: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= limit &&
    Buffer.byteLength(value) <= limit &&
    !!value.trim() &&
    !/[\p{Cs}\p{Cf}\ufffd]|[^\P{Cc}\n\t]/u.test(value)
  );
}
