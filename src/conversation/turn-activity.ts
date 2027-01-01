import {
  ActivityId,
  snapshotActivityContext,
  type ActivityContext,
  type ActivityFact,
} from "../watch/activity.js";
import type { ActivityProducer } from "../watch/producer.js";
import { ToolActivity } from "../tools/tool-activity.js";

export interface ConversationActivity {
  readonly producer: ActivityProducer;
  /** O executor pode fornecer diretamente o contexto da tentativa de um filho. */
  readonly context?: ActivityContext | (() => ActivityContext);
}

function root(): ActivityContext {
  return {
    relation: "root",
    profile: new ActivityId("profile"),
    session: new ActivityId("session"),
    turn: new ActivityId("turn"),
    task: new ActivityId("task"),
    agent: new ActivityId("agent"),
    attemptId: new ActivityId("attempt"),
    attempt: 0,
  };
}

type ProviderPhase = Extract<ActivityFact, { subject: "provider" }>["phase"];

function providerCall(signal: AbortSignal, emit: (fact: ActivityFact) => void) {
  const call = new ActivityId("call");
  const send = (phase: ProviderPhase) => {
    emit({ subject: "provider", phase, call });
  };
  const cancel = () => {
    send("cancel_requested");
  };
  send("started");
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });
  return {
    waiting() {
      emit({ subject: "provider", phase: "waiting", call, waitingFor: "provider" });
    },
    finish(phase: "completed" | "cancelled" | "failed") {
      signal.removeEventListener("abort", cancel);
      send(phase);
    },
  };
}

/** Um contexto por runTurn. O relógio, os contadores e os IDs do runtime ficam
 * reservados à conversa. Todas as chamadas compartilham a origem do host. */
export function turnActivity(host: ConversationActivity | undefined) {
  if (!host) return undefined;
  const { producer } = host;
  return producer.capture(() => {
    const source = host.context;
    const context =
      source === undefined
        ? root()
        : snapshotActivityContext(typeof source === "function" ? source() : source);
    const emit = (fact: ActivityFact) => {
      producer.emit(context, fact);
    };
    return {
      provider: (signal: AbortSignal) => producer.capture(() => providerCall(signal, emit)),
      tool: (signal: AbortSignal) => producer.capture(() => new ToolActivity(signal, emit)),
      decline(count: number, signal: AbortSignal, phase: "failed" | "refused") {
        for (let i = 0; i < count && !producer.failure; i++) this.tool(signal)?.finish(phase);
      },
    };
  });
}
