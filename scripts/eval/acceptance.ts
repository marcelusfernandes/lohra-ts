export interface Controls<T = boolean | null> {
  readonly inputs: T;
  readonly artifact: T;
  readonly actions: T;
  readonly effects: T;
}

export interface Task {
  readonly id: string;
  readonly split: "dev" | "holdout";
  readonly sha: string;
  readonly mode: "subscription" | "stub";
  readonly model: string;
  readonly modelVersion: string | null;
  readonly budget: { readonly tokens: number; readonly timeoutMs: number };
  readonly source: string;
  readonly criteria: Controls<string>;
  readonly expected: "block" | "delivery";
}

export interface Spend {
  readonly id: string;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly measuredZero?: boolean;
}

export interface Attempt {
  readonly id: string;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly exitCode: number | null;
  readonly intervention: "none" | "hint" | "restart" | "edit";
  readonly infrastructure: string | null;
  readonly envelope: Record<string, unknown> | null;
  readonly children: readonly Spend[] | null;
  readonly reviews: readonly Spend[] | null;
  readonly preflight?: { readonly model: string };
}

export function pinTask(_task: Task): Task & { readonly pinnedAt: number } {
  throw new Error("not implemented: pinTask");
}

export function assessTask(
  _plan: ReturnType<typeof pinTask>,
  _attempts: readonly Attempt[],
  _controls: Controls,
  _finishedAt = Date.now(),
): unknown {
  throw new Error("not implemented: assessTask");
}

export function inspectReport(
  _cwd: string,
  _plan: {
    source: string | null;
    draft?: string;
    require: "report" | "block" | "correction" | "test" | "readback";
  },
  _envelope: Record<string, unknown> | null,
): Controls {
  throw new Error("not implemented: inspectReport");
}

export function preflightSubscription(_options: {
  cliPath: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  profile: string;
  model: string;
}): unknown {
  throw new Error("not implemented: preflightSubscription");
}
