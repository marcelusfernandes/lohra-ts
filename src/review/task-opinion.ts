import { performance } from "node:perf_hooks";
import { types } from "node:util";

import {
  record,
  text,
  type Proof,
  type TaskReviewer,
  type TaskReviewResult,
  type TaskReviewView,
} from "./task-contract.js";

type Opinion = Pick<TaskReviewResult, "opinion" | "finding" | "reason">;
type OpinionInterruption = "timeout" | "cancelled";
interface OpinionTiming {
  readonly deadline: number;
  abortReason: OpinionInterruption | null;
}

const timings = new WeakMap<AbortSignal, OpinionTiming>();

export function opinionTiming(signal: AbortSignal): Readonly<OpinionTiming> | undefined {
  return timings.get(signal);
}

const invalid: Opinion = { opinion: null, finding: "insufficient", reason: "invalid" };
const basic = ["version", "decision"];
const detail = [...basic, "path", "line", "severity", "description", "evidence"];
const severities = ["low", "medium", "high", "critical"];

function opinion(view: TaskReviewView, proof: Proof, raw: unknown): Opinion {
  if (record(raw, basic) && raw.version === view.version) {
    if (raw.decision === "approve") return { opinion: "approve", finding: "none", reason: null };
    if (raw.decision === "insufficient")
      return { opinion: "insufficient", finding: "insufficient", reason: null };
    return invalid;
  }
  if (
    !record(raw, detail) ||
    raw.version !== view.version ||
    raw.decision !== "finding" ||
    raw.path !== view.path ||
    !severities.some((level) => level === raw.severity) ||
    !text(raw.description, 2048) ||
    !record(raw.evidence, ["observation", "quote", "claim"])
  )
    return invalid;
  const { observation, quote, claim } = raw.evidence;
  if (
    observation !== view.observation.id ||
    !text(quote, 4096) ||
    !view.after.some((row) => row.line === raw.line && row.text === quote) ||
    (claim !== "regression" && claim !== "failure" && claim !== "other") ||
    Buffer.byteLength(JSON.stringify(raw)) > 8192
  )
    return invalid;
  // A prova confirma apenas a afirmação estruturada sobre o controle.
  // Nenhuma causa ou atribuição à linha citada é inferida da descrição.
  const reproduced =
    claim === "regression"
      ? proof.verdict === "regression"
      : claim === "failure" && proof.candidate.status === "failed";
  return { opinion: "finding", finding: reproduced ? "reproduced" : "hypothesis", reason: null };
}

// Um sinal novo não repassa a razão privada do cancelamento. O adaptador do
// host é responsável por interromper a chamada ao receber o sinal.
export function requestOpinion(
  view: TaskReviewView,
  proof: Proof,
  review: TaskReviewer,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Opinion> {
  const controller = new AbortController();
  // O prazo monotônico permite ao adaptador decidir mesmo durante uma
  // autorização síncrona. O sinal preserva a interface e a razão privada.
  const timing: OpinionTiming = { deadline: performance.now() + timeoutMs, abortReason: null };
  timings.set(controller.signal, timing);
  return new Promise<Opinion>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      stop("timeout");
    }, timeoutMs);
    function done(result: Opinion) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      resolve(result);
    }
    function stop(reason: OpinionInterruption) {
      timing.abortReason = reason;
      done({ ...invalid, reason });
      controller.abort();
    }
    function cancel() {
      stop("cancelled");
    }
    function failed() {
      if (!interrupted()) done({ ...invalid, reason: "reviewer" });
    }
    function interrupted(): boolean {
      if (settled) return true;
      if (signal?.aborted) {
        cancel();
        return true;
      }
      if (performance.now() >= timing.deadline) {
        stop("timeout");
        return true;
      }
      return false;
    }
    function receive(value: unknown) {
      if (interrupted()) return;
      try {
        done(opinion(view, proof, value));
      } catch {
        done(invalid);
      }
    }
    if (signal?.aborted) {
      cancel();
      return;
    }
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const value = review(view, controller.signal);
      if (types.isPromise(value)) void value.then(receive, failed);
      else receive(value);
    } catch {
      failed();
    }
  });
}
