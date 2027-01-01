import { ActivityId, type ActivityContext, type ActivityFact } from "../watch/activity.js";
import type { ActivityProducer } from "../watch/producer.js";

type Child = Extract<ActivityContext, { relation: "direct" }>;

export interface DelegationActivity {
  readonly producer: ActivityProducer;
  readonly parent: () => ActivityContext;
  /** Um escritor pode acompanhar raízes independentes no mesmo perfil. */
  readonly independentSessions?: true;
}

export interface ChildActivity {
  readonly producer: ActivityProducer;
  readonly context: Child;
}

type Phase = Extract<ActivityFact, { subject: "task" }>["phase"];

function parentSnapshot(host: DelegationActivity): Extract<ActivityContext, { relation: "root" }> {
  const parent = host.parent();
  if (parent.relation !== "root") throw new Error("Pai inválido para delegação direta");
  const { profile, session, turn, task, agent, attemptId, attempt } = parent;
  return {
    relation: "root",
    profile,
    session,
    turn,
    task,
    agent,
    attemptId,
    ...(attempt === undefined ? {} : { attempt }),
  };
}

/** Uma única referência viva por tentativa, compartilhada com o executor.
 * A sessão do pai é estável, seu turno pode mudar entre spawn e collect. */
export class Delegation {
  private readonly producer: ActivityProducer;

  private constructor(
    private readonly host: DelegationActivity,
    private readonly parentSession: ActivityId<"session">,
    private readonly context: Child,
  ) {
    this.producer = host.producer;
    Object.freeze(this);
  }

  public static assign(host: DelegationActivity | undefined): Delegation | undefined {
    return host?.producer.capture(() => {
      const parent = parentSnapshot(host);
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

  public get child(): ChildActivity {
    return Object.freeze({ producer: this.producer, context: this.context });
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
      const parent = parentSnapshot(this.host);
      // O gateway pode abrir turnos da mesma sessão em contextos assíncronos
      // distintos. Compare o valor publicado, sem misturar coleta entre raízes.
      const profile = ActivityId.read(parent.profile, "profile");
      const session = ActivityId.read(parent.session, "session");
      const agent = ActivityId.read(parent.agent, "agent");
      if (
        !profile ||
        !session ||
        !agent ||
        profile !== ActivityId.read(this.context.profile, "profile")
      )
        throw new Error("Vínculo de delegação inválido");

      const sameSession = session === ActivityId.read(this.parentSession, "session");
      const sameAgent = agent === ActivityId.read(this.context.parent, "agent");
      if (!sameSession || !sameAgent) {
        // O painel compartilha um escritor entre raízes legítimas. O vínculo
        // pertence à raiz de origem. O resultado da coleta pertence ao núcleo.
        if (this.host.independentSessions && !sameSession && !sameAgent) return undefined;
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
