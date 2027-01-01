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

interface Line {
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

export async function reviewTask(
  _auth: TaskAuthorization,
  _review: TaskReviewer,
): Promise<unknown> {
  await Promise.resolve();
  throw new Error("not implemented: reviewTask");
}
