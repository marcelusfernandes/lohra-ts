import { ActivityId, type ActivityFact } from "../watch/activity.js";
import { observedFailure } from "../watch/call-failure.js";
import type { ToolArguments, ToolHandler } from "./types.js";

type ToolFact = Extract<ActivityFact, { subject: "tool" }>;
type Label = ToolFact["tool"];
type Phase = ToolFact["phase"];
type Outcome = "refused" | "returned" | "completed" | "cancelled" | "failed";

// A categoria acompanha a função original. Um override ou um nome parecido
// com o de uma ferramenta conhecida não adquire a identidade dela.
const builtins = new WeakMap<ToolHandler, Label>();
export function builtin(label: Label, handler: ToolHandler): ToolHandler {
  builtins.set(handler, label);
  return handler;
}

// A passagem até o parser é síncrona. Cada parse produz um objeto distinto,
// inclusive para duas posições que reutilizem até o mesmo objeto ToolCall.
// Nenhuma propriedade, nem um símbolo, é acrescentada à mensagem ou aos args.
const proposals = new WeakMap<object, ToolActivity>();
const operations = new WeakMap<ToolArguments, ToolActivity>();

export function bindToolActivity(call: object, args: ToolArguments): (() => void) | undefined {
  const proposal = proposals.get(call);
  if (proposal) {
    proposals.delete(call);
    operations.set(args, proposal);
    return () => {
      operations.delete(args);
    };
  }
}

export function toolActivity(args: ToolArguments): ToolActivity | undefined {
  return operations.get(args);
}

export class ToolActivity {
  private readonly call = new ActivityId("call");
  private tool: Label = "unknown";
  private done = false;
  private started = false;
  private readonly cancel = () => {
    this.send("cancel_requested");
  };

  constructor(
    private readonly signal: AbortSignal,
    private readonly emit: (fact: ActivityFact) => void,
  ) {
    this.send("evaluating");
  }

  private send(phase: Phase) {
    this.emit({ subject: "tool", phase, call: this.call, tool: this.tool });
  }

  public admit(): void {
    this.send("admitted");
    if (this.signal.aborted) this.cancel();
    else this.signal.addEventListener("abort", this.cancel, { once: true });
  }

  public dispatch<T>(call: object, dispatch: () => T): T {
    proposals.set(call, this);
    try {
      return dispatch();
    } finally {
      proposals.delete(call);
    }
  }

  public handler(handler: ToolHandler): void {
    const tool = builtins.get(handler);
    if (tool) this.start(tool);
  }

  public start(tool: Label): void {
    if (this.done || this.started) return;
    this.tool = tool;
    this.started = true;
    this.send("started");
  }

  /** Só os envelopes locais de toolError/toolResult têm primeira chave
   * conhecida. Não analise o conteúdo livre de um despacho opaco. */
  public result(content: string): void {
    if (this.done || !this.started || typeof content !== "string") return;
    if (content.startsWith('{"error":')) this.finish("failed");
    else if (content.startsWith('{"ok":true')) this.finish("completed");
  }

  public handlerFault(error: unknown, abortError: boolean): void {
    this.finish(observedFailure(error, this.signal, abortError));
  }

  public finish(phase: Outcome, tool = this.tool): void {
    if (this.done) return;
    this.done = true;
    this.signal.removeEventListener("abort", this.cancel);
    this.tool = tool;
    this.send(phase);
  }
}
