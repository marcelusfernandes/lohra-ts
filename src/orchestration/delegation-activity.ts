import { ActivityId, type ActivityContext, type ActivityFact } from "../watch/activity.js";
import type { ActivityProducer } from "../watch/producer.js";

type Child = Extract<ActivityContext, { relation: "direct" }>;

export interface DelegationActivity {
  readonly producer: ActivityProducer;
  readonly parent: () => ActivityContext;
}

export interface ChildActivity {
  readonly producer: ActivityProducer;
  readonly context: Child;
}

type Phase = Extract<ActivityFact, { subject: "task" }>["phase"];

/** Uma única referência viva por tentativa, compartilhada com o executor.
 * A sessão do pai é estável, seu turno pode mudar entre spawn e collect. */
export class Delegation implements ChildActivity {
  public readonly producer: ActivityProducer;

  private constructor(
    private readonly host: DelegationActivity,
    private readonly parentSession: ActivityId<"session">,
    public readonly context: Child,
  ) {
    this.producer = host.producer;
    Object.freeze(this);
  }

  public static assign(host: DelegationActivity | undefined): Delegation | undefined {
    return host?.producer.capture(() => {
      const parent = host.parent();
      if (parent.relation !== "root") throw new Error("Pai inválido para delegação direta");
      const child = new Delegation(
        host,
        parent.session,
        Object.freeze({
          relation: "direct",
          profile: parent.profile,
          parent: parent.agent,
          session: new ActivityId("session"),
          agent: new ActivityId("agent"),
          task: new ActivityId("task"),
          turn: new ActivityId("turn"),
          attemptId: new ActivityId("attempt"),
          attempt: 0,
        }),
      );
      child.emit("assigned");
      return child;
    });
  }

  public resume(): Delegation | undefined {
    return this.producer.capture(() => {
      const child = new Delegation(
        this.host,
        this.parentSession,
        Object.freeze({
          ...this.context,
          turn: new ActivityId("turn"),
          attemptId: new ActivityId("attempt"),
          attempt: (this.context.attempt ?? 0) + 1,
        }),
      );
      child.emit("steered");
      return child;
    });
  }

  public emit(phase: Exclude<Phase, "collected" | "waiting">): void {
    this.producer.emit(this.context, { subject: "task", phase });
  }

  /** Capture a tentativa que o pai está coletando ANTES do await. Uma nova
   * orientação ou mudança de turno não transfere uma espera já iniciada. */
  public collect(waiting: boolean): (() => void) | undefined {
    return this.producer.capture(() => {
      const parent = { ...this.host.parent() };
      if (
        parent.profile !== this.context.profile ||
        parent.session !== this.parentSession ||
        parent.agent !== this.context.parent ||
        parent.relation !== "root"
      ) {
        throw new Error("Vínculo de delegação inválido");
      }
      const link = {
        subject: "task",
        child: this.context.agent,
        childAttemptId: this.context.attemptId,
      } as const;
      if (waiting) this.producer.emit(parent, { ...link, phase: "waiting", waitingFor: "child" });
      return () => {
        this.producer.emit(parent, { ...link, phase: "collected" });
      };
    });
  }
}
