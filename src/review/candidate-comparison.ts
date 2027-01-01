import { performance } from "node:perf_hooks";
import {
  runMacCommand,
  isMacCommandCancellation,
  type MacOutput,
} from "../tools/terminal-macos-run.js";
import { prepareCandidate, type CandidateOptions, type PreparedCandidate } from "./candidate.js";
import { authorize, bind } from "./candidate-control.js";
import { fault, refuse } from "./candidate-policy.js";

export interface ComparisonOptions extends CandidateOptions {
  command: string;
  timeoutMs: number;
  control: { expected: string; defective: string };
}

interface Version {
  readonly status:
    | "passed"
    | "failed"
    | "insufficient"
    | "infrastructure"
    | "interrupted"
    | "inconsistent"
    | "skipped";
  readonly gap: string | null;
  readonly exitCode: number | null;
  readonly elapsedMs: number;
  readonly attempts: number;
  readonly residues: number | null;
  readonly outputBytes: number | null;
}

interface Receipt {
  readonly verdict: "preserved" | "fixed" | "preexisting" | "regression" | "inconclusive";
  readonly commandSha256: string;
  readonly authorizationSha256: string;
  readonly inputs: PreparedCandidate["receipt"];
  readonly base: Version;
  readonly candidate: Version;
}

interface Comparison {
  readonly base: string;
  readonly candidate: string;
  run(): Promise<Receipt>;
  verify(): Promise<Receipt>;
  cleanup(): Promise<void>;
}

type Outcome = Pick<Version, "status" | "gap">;
type Authorization = ReturnType<typeof authorize>;
type Bound = ReturnType<typeof bind>;

function observe({ truncated, exitCode, stdout, stderr }: MacOutput, plan: Authorization): Outcome {
  if (truncated) return { status: "insufficient", gap: "truncated" };
  if (
    plan.command.startsWith("node --test ") &&
    exitCode !== 0 &&
    /spawn.*EPERM/u.test(stderr + "\n" + stdout)
  )
    return { status: "infrastructure", gap: "spawn-denied" };
  if (exitCode !== 0 || stderr)
    return { status: "insufficient", gap: exitCode ? "exit" : "stderr" };
  if (stdout === plan.expected) return { status: "passed", gap: null };
  if (stdout === plan.defective) return { status: "failed", gap: null };
  return { status: "insufficient", gap: "unknown-output" };
}

function failure(error: unknown): Outcome {
  const message = error instanceof Error ? error.message : "";
  if (message.includes("macOS cleanup failed")) return { status: "infrastructure", gap: "cleanup" };
  if (isMacCommandCancellation(error)) return { status: "interrupted", gap: "cancelled" };
  if (message.startsWith("command timed out")) return { status: "interrupted", gap: "timeout" };
  if (message.startsWith("macOS command terminated by signal"))
    return { status: "interrupted", gap: "signal" };
  return { status: "infrastructure", gap: "unavailable" };
}

function skipped(): Version {
  return Object.freeze({
    status: "skipped",
    gap: "blocked",
    elapsedMs: 0,
    exitCode: null,
    outputBytes: null,
    residues: null,
    attempts: 0,
  });
}

function decide(base: Version, candidate: Version): Receipt["verdict"] {
  if (base.status === "passed") {
    if (candidate.status === "passed") return "preserved";
    if (candidate.status === "failed") return "regression";
  }
  if (base.status === "failed") {
    if (candidate.status === "passed") return "fixed";
    if (candidate.status === "failed") return "preexisting";
  }
  return "inconclusive";
}

async function measure(
  plan: Authorization,
  bound: Bound,
  side: "base" | "candidate",
): Promise<Version> {
  const start = performance.now();
  let attempts = 0;
  let output: MacOutput | undefined;
  let outcome: Outcome;
  const guard = { changed: false };
  let residues: number | null = null;
  try {
    const { signal } = plan.plan;
    const root = bound[side].root.path;
    output = await runMacCommand({
      root,
      cwd: root,
      command: plan.command,
      timeoutMs: plan.timeoutMs,
      ...(signal ? { signal } : {}),
      evaluation: {
        driver: plan.driver,
        beforeDispatch(effective) {
          guard.changed = true;
          if (
            attempts ||
            effective.command !== plan.command ||
            effective.cwd !== root ||
            effective.driver !== plan.driver ||
            effective.timeoutMs !== plan.timeoutMs ||
            effective.signal !== signal
          )
            refuse("dispatch");
          bound.beforeDispatch();
          guard.changed = false;
          attempts++;
        },
      },
    });
    outcome =
      attempts === 1 ? observe(output, plan) : { status: "insufficient", gap: "unobserved" };
  } catch (error) {
    outcome = guard.changed ? { status: "inconsistent", gap: "precondition" } : failure(error);
  }
  try {
    residues = bound[side].residues();
    await bound.verify();
    if (residues) refuse("residue");
  } catch (error) {
    const { code } = fault(error);
    if (code === "cancelled" && outcome.gap === "cleanup") {
      // O cancelamento não confirma que o supervisor conseguiu encerrar o grupo.
      outcome = { status: "interrupted", gap: "cleanup" };
    } else if (code === "cancelled" || code === "timeout") {
      outcome = { status: "interrupted", gap: code };
    } else {
      outcome = { status: "inconsistent", gap: residues ? "residue" : code };
    }
  }
  return Object.freeze({
    ...outcome,
    attempts,
    residues,
    exitCode: output?.exitCode ?? null,
    elapsedMs: Math.ceil(performance.now() - start),
    outputBytes: output
      ? Buffer.byteLength(output.stdout) + Buffer.byteLength(output.stderr)
      : null,
  });
}

// O único programa autorizado é o da referência. O julgamento da saída
// funcional acontece no coletor, depois que o grupo de processos encerrou.
export async function authorizeCandidate(options: ComparisonOptions): Promise<Comparison> {
  let prepared: PreparedCandidate | undefined;
  try {
    const auth = authorize(options);
    const { source, tempRoot, scope, reference, limits, commandSha256 } = auth;
    const { signal } = auth.plan;
    const copies = await prepareCandidate({
      source,
      tempRoot,
      scope,
      reference,
      limits,
      ...(signal ? { signal } : {}),
    });
    prepared = copies;
    const bound = bind(options, auth, copies);
    await bound.verify();
    let used = false;
    let busy = false;
    let closed = false;
    let stale = false;
    let receipt: Receipt | undefined;

    return Object.freeze({
      base: copies.base,
      candidate: copies.candidate,
      async run(...extra: never[]) {
        if (used || closed) refuse("used");
        if (extra.length) refuse("authorization");
        used = true;
        busy = true;
        try {
          await bound.verify();
          const base = await measure(auth, bound, "base");
          const stop =
            base.status === "inconsistent" ||
            base.status === "interrupted" ||
            base.gap === "cleanup";
          const candidate = stop ? skipped() : await measure(auth, bound, "candidate");
          stale = stop || candidate.status === "inconsistent";
          receipt = Object.freeze({
            verdict: decide(base, candidate),
            commandSha256,
            authorizationSha256: bound.authorizationSha256,
            inputs: copies.receipt,
            base,
            candidate,
          });
          return receipt;
        } catch (error) {
          throw fault(error);
        } finally {
          busy = false;
        }
      },
      async verify(...extra: never[]) {
        if (!receipt || closed || stale || busy || extra.length) refuse("stale");
        busy = true;
        try {
          await bound.verify();
          return receipt;
        } catch (error) {
          stale = true;
          throw fault(error);
        } finally {
          busy = false;
        }
      },
      async cleanup() {
        if (busy) refuse("busy");
        closed = true;
        await copies.cleanup();
      },
    });
  } catch (error) {
    try {
      await prepared?.cleanup();
    } catch {
      throw fault(error, true);
    }
    throw fault(error);
  }
}
