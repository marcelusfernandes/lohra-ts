import { TaintTracker, taintWrap, type ToolDispatchLike } from "./sandbox.js";

class SessionTaintTracker extends TaintTracker {
  public constructor(
    private readonly id: string,
    private readonly markedSessions: Set<string>,
  ) {
    super();
  }

  public override get tainted(): boolean {
    return this.markedSessions.has(this.id);
  }

  public override mark(): void {
    this.markedSessions.add(this.id);
  }
}

/** An acquisition reads its launch session's live origin and carries the run's prior origin. */
export class WorkflowRunTaint {
  public constructor(
    private readonly session: TaintTracker,
    private received: boolean,
  ) {}

  public get tainted(): boolean {
    return this.received || this.session.tainted;
  }

  public markReceived(): void {
    this.received = true;
  }

  public wrap(base: ToolDispatchLike): ToolDispatchLike {
    return taintWrap(base, this.session);
  }
}

/** Captures the submitting session before work becomes asynchronous. */
export class WorkflowSessionTaint {
  private readonly markedSessions = new Set<string>();

  public constructor(
    private readonly defaultTracker = new TaintTracker(),
    private readonly sessionId?: () => string | null,
  ) {}

  public get currentTainted(): boolean {
    if (this.sessionId === undefined) return this.defaultTracker.tainted;
    const id = this.sessionId();
    return id !== null && this.markedSessions.has(id);
  }

  public capture(priorTainted = false): WorkflowRunTaint {
    if (this.sessionId === undefined)
      return new WorkflowRunTaint(this.defaultTracker, priorTainted);
    const id = this.sessionId();
    // Cold auto-resumes have only the run's durable origin and no submitting session.
    if (id === null) return new WorkflowRunTaint(new TaintTracker(), priorTainted);

    return new WorkflowRunTaint(new SessionTaintTracker(id, this.markedSessions), priorTainted);
  }
}
