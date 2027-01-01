import type { SpawnConfig } from "../orchestration/core.js";
import type { DelegationActivity } from "../orchestration/delegation-activity.js";
import type { WorkflowEvent } from "../workflow/engine-contract.js";
import type { CausalContext, SteerOutcome } from "../workflow/runtime.js";
import { ActivityId, snapshotActivityContext, type ActivityContext } from "./activity.js";
import type { ActivityProducer } from "./producer.js";

type Flow = Extract<ActivityContext, { relation: "workflow" }>;
export type WorkflowScope = Readonly<{ producer: ActivityProducer; context: Flow }>;
type Wrap = NonNullable<SpawnConfig["wrapDispatch"]>;
type Forward = (event: WorkflowEvent) => void;
type Segment = WorkflowScope;
type Run = {
  readonly id: ActivityId<"run">;
  readonly task: ActivityId<"task">;
  readonly steps: Map<string, ActivityId<"step">>;
  readonly segments: Map<string, Segment>;
};

// O serviço já repassa a mesma função do host a cada aquisição. Só uma função
// criada por observe tem esse vínculo. Eventos vindos do motor não o concedem.
const observers = new WeakMap<Forward, WorkflowActivity>();

export function workflowObserver(forward: Forward | undefined): WorkflowActivity | undefined {
  return forward && observers.get(forward);
}

// Interrompe só o produtor, sem reatribuir silenciosamente uma identidade.
// Vale também para uso direto do runtime, sem serviço nem dispose.
function bounded<K, V>(map: Map<K, V>, key: K, value: V): V {
  if (map.size >= 4096) throw new Error("Limite de vínculos de workflow");
  map.set(key, value);
  return value;
}

export class WorkflowAttempt {
  private started = false;
  private closed = false;
  private cancelling = false;
  constructor(
    public readonly scope: WorkflowScope,
    public readonly segment: Segment,
    public readonly wrap: Wrap,
    private readonly reopened = false,
  ) {}

  public enter(): WorkflowScope {
    if (!this.started && !this.closed) {
      this.started = true;
      this.emit("started");
    }
    return this.scope;
  }

  public collect(wait: boolean): void {
    if (wait && !this.closed) {
      this.segment.producer.emit(this.segment.context, {
        subject: "task",
        phase: "waiting",
        waitingFor: "child",
      });
    }
  }

  public emit(
    phase:
      | "assigned"
      | "steered"
      | "started"
      | "cancel_requested"
      | "completed"
      | "cancelled"
      | "failed",
  ): void {
    if (this.closed) return;
    if (phase === "cancel_requested") {
      if (this.cancelling) return;
      this.cancelling = true;
    }
    this.scope.producer.emit(this.scope.context, { subject: "task", phase });
  }

  public settle(wait: boolean, status: "complete" | "failed" | "cancelled"): void {
    // L7: a sondagem sem espera pode devolver a conclusão do turno anterior.
    if (this.reopened && !wait) return;
    this.emit(status === "complete" ? "completed" : status);
    this.closed = true;
  }
}

/** Uma instância por sessão do host, compartilhada entre o serviço, o
 * adaptador e o executor. IDs da auditoria nunca atravessam a projeção. */
export class WorkflowActivity {
  readonly #runs = new Map<string, Run>();
  readonly #leaves = new Map<string, WorkflowAttempt>();
  private readonly producer: ActivityProducer;
  #factory: ReturnType<typeof ActivityId.workflowIds> | undefined;

  constructor(
    private readonly host: DelegationActivity,
    ids?: ReturnType<typeof ActivityId.workflowIds>,
  ) {
    this.producer = host.producer;
    this.#factory = ids;
  }

  public observe(forward?: Forward): Forward {
    const bound: Forward = (event) => {
      forward?.(event);
    };
    observers.set(bound, this);
    return bound;
  }

  get #ids() {
    // A geração da chave também fica dentro de producer.capture.
    return (this.#factory ??= ActivityId.workflowIds());
  }

  #run(runId: string): Run {
    return (
      this.#runs.get(runId) ??
      bounded(this.#runs, runId, {
        id: this.#ids.run(runId),
        task: this.#ids.task(runId),
        steps: new Map(),
        segments: new Map(),
      })
    );
  }

  #segment(runId: string, segmentId: string, attempt?: number): Segment {
    const run = this.#run(runId);
    const existing = run.segments.get(segmentId);
    if (existing) return existing;
    const root = snapshotActivityContext(this.host.parent());
    if (root.relation !== "root") throw new Error("Pai inválido para workflow");
    const context: Flow = Object.freeze({
      relation: "workflow",
      profile: root.profile,
      session: root.session,
      turn: root.turn,
      parent: root.agent,
      task: run.task,
      agent: null,
      run: run.id,
      segment: new ActivityId("segment"),
      attemptId: new ActivityId("attempt"),
      ...(attempt === undefined ? {} : { attempt }),
    });
    return bounded(run.segments, segmentId, Object.freeze({ producer: this.producer, context }));
  }

  public begin(runId: string, segmentId: string, attempt: number): void {
    this.producer.capture(() => {
      const { context } = this.#segment(runId, segmentId, attempt);
      this.producer.emit(context, { subject: "task", phase: attempt > 1 ? "resumed" : "started" });
    });
  }

  public end(runId: string, segmentId: string, status: string): void {
    const run = this.#runs.get(runId);
    const segment = run?.segments.get(segmentId);
    if (!run || !segment) return;
    const phase =
      status === "complete"
        ? "completed"
        : status === "paused"
          ? "paused"
          : status === "cancelled" || status === "interrupted"
            ? "cancelled"
            : "failed";
    this.producer.emit(segment.context, { subject: "task", phase });
    for (const [id, leaf] of this.#leaves) if (leaf.segment === segment) this.#leaves.delete(id);
    run.segments.delete(segmentId);
    if (run.segments.size === 0) this.#runs.delete(runId);
  }

  #scope(cc: CausalContext, segment: Segment, agent: boolean): WorkflowScope {
    const { steps } = this.#run(cc.runId);
    // A posição lógica acompanha o caminho completo e a posição no fan-out.
    // O número da tentativa e o id da aquisição não fazem parte da posição.
    const position = JSON.stringify([cc.runId, cc.nodePath, cc.role, cc.itemIndex, cc.stageIndex]);
    const reference = this.#ids.step(position);
    const key = ActivityId.read(reference, "step");
    if (!key) throw new Error("Posição de workflow inválida");
    const step = steps.get(key) ?? bounded(steps, key, reference);
    const context = Object.freeze({
      ...segment.context,
      step,
      task: new ActivityId("task"),
      attempt: cc.attempt,
      attemptId: new ActivityId("attempt"),
      ...(agent
        ? {
            session: new ActivityId("session"),
            agent: new ActivityId("agent"),
            turn: new ActivityId("turn"),
          }
        : {}),
    });
    return Object.freeze({ producer: this.producer, context });
  }

  public call(cc: CausalContext): WorkflowScope | undefined {
    return this.producer.capture(() =>
      this.#scope(cc, this.#segment(cc.runId, cc.segmentId), false),
    );
  }

  public spawn(cc: CausalContext, id: string, wrap: Wrap): void {
    this.producer.capture(() => {
      const segment = this.#segment(cc.runId, cc.segmentId);
      const leaf = new WorkflowAttempt(this.#scope(cc, segment, true), segment, wrap);
      bounded(this.#leaves, id, leaf);
      leaf.emit("assigned");
    });
  }

  public child(
    config: Pick<SpawnConfig, "workflowSandbox" | "wrapDispatch">,
    subId: string,
  ): WorkflowScope | undefined {
    const leaf = this.#leaves.get(subId);
    return config.workflowSandbox && config.wrapDispatch === leaf?.wrap ? leaf?.enter() : undefined;
  }

  public attempt(id: string): WorkflowAttempt | undefined {
    return this.#leaves.get(id);
  }

  public dispose(id: string): void {
    this.#leaves.delete(id);
  }

  public steer(id: string, outcome: SteerOutcome | null, cc?: CausalContext): void {
    const prior = this.#leaves.get(id);
    if (!prior || !outcome || outcome.refused) return;
    if (outcome.queued) {
      prior.emit("steered");
      return;
    }
    this.producer.capture(() => {
      const stable = { ...prior.scope.context };
      delete stable.attempt;
      const context = Object.freeze({
        ...stable,
        turn: new ActivityId("turn"),
        attemptId: new ActivityId("attempt"),
        ...(cc ? { attempt: cc.attempt } : {}),
      });
      const scope = Object.freeze({ producer: this.producer, context });
      const next = new WorkflowAttempt(scope, prior.segment, prior.wrap, true);
      this.#leaves.set(id, next);
      next.emit("steered");
    });
  }
}
