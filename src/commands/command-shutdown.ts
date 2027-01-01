// Ordem de consumo, não de aquisição. O workflow também pode usar ferramentas.
// A verificação final do chat roda depois dos filhos e ainda sob a posse.
const steps = [
  "pending",
  "signal",
  "approvalCallback",
  "approvalYolo",
  "approvalReset",
  "core",
  "workflow",
] as const;
const clients = ["pool", "poolClient", "mcp", "vision", "image"] as const;
// O erro do WebSocket pode causar o prazo excedido no listener. Preserve
// a causa antes da consequência, independentemente da ordem das promessas.
const order = [
  "websocket",
  "listener",
  "scheduler",
  ...steps,
  ...clients,
  "verifiedSignal",
  "release",
  "database",
  "deadline",
] as const;
type Stage = Exclude<(typeof order)[number], "deadline">;
type Close = () => void | Promise<void>;
type Observed = () => readonly unknown[];
type Task = { readonly close: Close; readonly observed: Observed | undefined };
type Outcome<T> = { value: T } | { error: unknown };

async function settle<T>(operation: () => T | Promise<T>): Promise<Outcome<T>> {
  try {
    return { value: await operation() };
  } catch (error) {
    return { error };
  }
}

// O prazo limita a espera do chamador. Não autoriza fechar o banco ou
// liberar a posse enquanto ainda houver código com acesso a eles.
const SHUTDOWN_DEADLINE_MS = 30_000;

/** Uma instância por comando. Registre cada recurso logo após adquiri-lo,
 * inclusive quando ainda há etapas de inicialização que podem lançar. */
export class CommandShutdown {
  private readonly tasks = new Map<Stage, Task>();
  private readonly failures = new Map<(typeof order)[number], unknown>();
  private readonly running = new Set<Stage>();
  private readonly operations: unknown[] = [];

  constructor(private readonly publicErrors = false) {}

  readonly trackCapacity = (_settlement: Promise<void>): void => {
    throw new Error("not implemented: trackCapacity");
  };

  // Um grupo pode observar várias falhas enquanto ainda aguarda uma
  // ferramenta. O prazo consulta o grupo sem chamar close uma segunda vez.
  defer(stage: Stage, close: Close, observed?: Observed): void {
    this.tasks.set(stage, { close, observed });
  }

  // Erros de operação já traduzidos para um código de saída só precisam
  // voltar a ser propagados quando a própria limpeza também falhar.
  operation(error: unknown): void {
    this.operations.push(error);
  }

  get failed(): boolean {
    return this.failures.size > 0;
  }

  get releaseFailure(): unknown {
    return this.failures.get("release");
  }

  private get failedStages() {
    return order.filter((stage) => this.failures.has(stage));
  }

  get diagnostic(): string {
    const names: string[] = this.failedStages;
    if (this.operations.length) names.unshift("operation");
    if (this.failures.has("deadline")) names.push(...this.running);
    return "shutdown failed (" + names.join(", ") + ")";
  }

  private cause(): unknown {
    // A CLI percorre cause e AggregateError.errors. Só nomes fixos de
    // etapas podem atravessar essa fronteira, nunca as mensagens recebidas.
    if (this.publicErrors) return new Error(this.diagnostic);
    const errors = [...this.operations];
    for (const stage of order) {
      if (this.failures.has(stage)) errors.push(this.failures.get(stage));
      else if (stage !== "deadline") {
        // O cron já pode ter registrado falhas mesmo antes de chegarmos
        // à sua espera, por exemplo se o WebSocket continua ocupado.
        const observed = this.tasks.get(stage)?.observed;
        if (!observed) continue;
        try {
          for (const error of observed()) errors.push(error);
        } catch (error) {
          errors.push(error);
        }
      }
    }
    return errors.length === 1
      ? errors[0]
      : new AggregateError(errors, this.diagnostic, { cause: errors[0] });
  }

  private async attempt(stage: Stage): Promise<void> {
    const task = this.tasks.get(stage);
    if (!task) return;
    this.running.add(stage);
    const outcome = await settle(task.close);
    this.running.delete(stage);
    // A partir daqui só vale o resultado final do grupo, sem duplicá-lo.
    this.tasks.delete(stage);
    if ("error" in outcome) {
      this.failures.set(stage, outcome.error);
      if (this.failures.has("deadline")) console.warn("shutdown failed after deadline: " + stage);
    }
  }

  private async drain<T, R>(outcome: Outcome<T>, finish: (value: T) => R): Promise<R> {
    // Pare o listener antes de fechar as conexões. O sinal deve interromper
    // também o job ativo, sem esperar o fechamento do último socket.
    await Promise.all([
      this.attempt("listener"),
      this.attempt("websocket"),
      this.attempt("scheduler"),
    ]);
    for (const stage of steps) if (this.tasks.has(stage)) await this.attempt(stage);
    await Promise.all(clients.map((stage) => this.attempt(stage)));
    await this.attempt("verifiedSignal");
    let result: Outcome<R> | undefined;
    if ("value" in outcome && !this.failed) {
      result = await settle(() => finish(outcome.value));
      if ("error" in result) this.operation(result.error);
    }
    await this.attempt("release");
    await this.attempt("database");
    if (this.failed) throw this.cause();
    if (!result || "error" in result) throw this.operations.at(-1);
    return result.value;
  }

  async run<T, R>(operation: () => Promise<T>, finish: (value: T) => R): Promise<R> {
    const outcome = await settle(operation);
    if ("error" in outcome) this.operation(outcome.error);
    let timer: NodeJS.Timeout | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          this.failures.set("deadline", new Error("shutdown deadline exceeded"));
          const cause = this.cause();
          reject(cause instanceof Error ? cause : new Error(this.diagnostic, { cause }));
        }, SHUTDOWN_DEADLINE_MS);
      });
      return await Promise.race([this.drain(outcome, finish), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
}
