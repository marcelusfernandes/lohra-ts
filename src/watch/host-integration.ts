import { AsyncLocalStorage } from "node:async_hooks";
import { ConversationCancelledError } from "../conversation/errors.js";
import type { ConversationActivity } from "../conversation/turn-activity.js";
import type { DelegationActivity } from "../orchestration/delegation-activity.js";
import type { StateConnection } from "../state/connection.js";
import { stateDatabasePath } from "../state/connection.js";
import { ActivityId, type ActivityContext, type PublicActivity } from "./activity.js";
import { ActivityProducer } from "./producer.js";
import { WorkflowActivity } from "./workflow-activity.js";
import { ActivityWriter } from "./writer.js";

type Root = Extract<ActivityContext, { relation: "root" }>;
type Environment = Readonly<Record<string, string | undefined>>;

function reportFailure(reason: string): void {
  process.emitWarning("watch: observação indisponível (" + reason + ")");
}

/** Uma origem por comando. Cada chamada mantém o próprio contexto mesmo
 * quando outra sessão ou turno passa pelo mesmo processo. */
export class ActivityHost {
  readonly #scope = new AsyncLocalStorage<Root>();
  readonly #sessions = new WeakMap<ActivityId<"agent">, ActivityId<"session">>();
  readonly #producer: ActivityProducer;
  #closing: Promise<void> | undefined;
  readonly conversation: ConversationActivity;
  readonly delegation: DelegationActivity;
  readonly workflow: WorkflowActivity;

  constructor(
    private readonly ids: ReturnType<typeof ActivityId.profileIds>,
    private readonly writer: ActivityWriter,
  ) {
    this.#producer = new ActivityProducer({
      publish: writer.publish,
      associateSession: (context) => {
        if (context.relation === "root" || !context.parent) return context;
        const session = this.#sessions.get(context.parent);
        if (!session || session === context.session) return context;
        return { ...context, session, childSession: context.session };
      },
      onFailure: (reason, rejected) => {
        void this.stop(reason === "capacity" ? rejected : undefined);
      },
    });

    const parent = () => {
      const context = this.#scope.getStore();
      if (!context) throw new Error("Turno de origem indisponível");
      return context;
    };
    this.conversation = { producer: this.#producer, context: parent };
    this.delegation = { producer: this.#producer, parent, independentSessions: true };
    this.workflow = new WorkflowActivity(this.delegation, ids.workflow);
  }

  public run<T>(session: string, execute: () => Promise<T>): Promise<T> {
    const context = this.#producer.capture(() => this.root(session));
    if (!context) return execute();
    return this.#scope.run(context, async () => {
      const emit = (phase: "assigned" | "started" | "completed" | "cancelled" | "failed") => {
        this.#producer.emit(context, { subject: "task", phase });
      };
      emit("assigned");
      emit("started");
      try {
        const result = await execute();
        emit("completed");
        return result;
      } catch (error) {
        const cancelled = this.#producer.capture(() => error instanceof ConversationCancelledError);
        emit(cancelled ? "cancelled" : "failed");
        throw error;
      }
    });
  }

  private root(source: string): Root {
    const session = this.ids.session(source);
    const agent = this.ids.agent(source);
    this.#sessions.set(agent, session);
    return Object.freeze({
      relation: "root",
      profile: this.ids.profile,
      session,
      turn: new ActivityId("turn"),
      task: new ActivityId("task"),
      agent,
      attemptId: new ActivityId("attempt"),
      attempt: 0,
    });
  }

  public async close(): Promise<void> {
    // Deixe as microtarefas do último fato entregarem o lote ao escritor.
    await Promise.resolve();
    await this.stop();
  }

  private stop(rejectedByProducer?: PublicActivity): Promise<void> {
    this.#closing ??= this.finish(rejectedByProducer);
    return this.#closing;
  }

  private async finish(rejectedByProducer?: PublicActivity): Promise<void> {
    try {
      await this.writer.closeAndDrain(rejectedByProducer);
    } catch {
      reportFailure("storage");
      return;
    }
    const reason = this.writer.failure ?? this.#producer.failure?.reason;
    if (reason) reportFailure(reason);
  }
}

export function openActivityHost(
  connection: StateConnection,
  environment: Environment,
): ActivityHost | undefined {
  if (environment.LOHRA_WATCH === "0") return undefined;
  try {
    const row = connection.database
      .prepare("SELECT generation FROM activity_clock WHERE singleton = 1")
      .get() as { generation?: unknown } | undefined;
    const generation = row?.generation;
    if (typeof generation !== "string" || !/^[a-f0-9]{32}$/u.test(generation))
      throw new Error("Geração de atividade indisponível");
    const ids = ActivityId.profileIds(generation);
    const writer = new ActivityWriter(stateDatabasePath(environment), { profile: ids.profile });
    if (!writer.failure) return new ActivityHost(ids, writer);
    reportFailure(writer.failure);
  } catch {
    reportFailure("storage");
  }
  return undefined;
}

export function observeTurn<T>(
  host: ActivityHost | undefined,
  session: string,
  execute: () => Promise<T>,
): Promise<T> {
  return host ? host.run(session, execute) : execute();
}
