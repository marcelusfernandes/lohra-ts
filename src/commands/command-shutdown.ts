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
  "pool",
  "poolClient",
  "mcp",
  "vision",
  "image",
  "verifiedSignal",
] as const;
type Stage =
  (typeof steps)[number] | "listener" | "websocket" | "scheduler" | "release" | "database";
type Close = () => void | Promise<void>;
type Failure = { stage: Stage | "deadline"; error: unknown };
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
  private readonly tasks: Partial<Record<Stage, Close>> = {};
  private readonly failures: Failure[] = [];
  private readonly operations: unknown[] = [];

  constructor(private readonly publicErrors = false) {}

  defer(stage: Stage, close: Close): void {
    this.tasks[stage] = close;
  }

  // Erros de operação já traduzidos para um código de saída só precisam
  // voltar a ser propagados quando a própria limpeza também falhar.
  operation(error: unknown): void {
    this.operations.push(error);
  }

  get failed(): boolean {
    return this.failures.length > 0;
  }

  get lostFence(): boolean {
    return this.failures.some(
      ({ stage, error }) =>
        stage === "release" && error instanceof Error && error.message === "CHAT_EFFECT_FENCE_LOST",
    );
  }

  get diagnostic(): string {
    const names = this.failures.map(({ stage }) => stage);
    return (
      "shutdown failed (" + (this.operations.length ? "operation, " : "") + names.join(", ") + ")"
    );
  }

  private cause(): unknown {
    // A CLI percorre cause e AggregateError.errors. Só nomes fixos de
    // etapas podem atravessar essa fronteira, nunca as mensagens recebidas.
    if (this.publicErrors) return new Error(this.diagnostic);
    const errors = [...this.operations, ...this.failures.map(({ error }) => error)];
    return errors.length === 1
      ? errors[0]
      : new AggregateError(errors, this.diagnostic, { cause: errors[0] });
  }

  private async attempt(stage: Stage): Promise<void> {
    const close = this.tasks[stage];
    if (!close) return;
    const outcome = await settle(close);
    if ("error" in outcome) this.failures.push({ stage, error: outcome.error });
  }

  private async drain<T, R>(outcome: Outcome<T>, finish: (value: T) => R): Promise<R> {
    // Pare o listener antes de fechar as conexões. O sinal deve interromper
    // também o job ativo, sem esperar o fechamento do último socket.
    await Promise.all([
      this.attempt("listener"),
      this.attempt("websocket"),
      this.attempt("scheduler"),
    ]);
    for (const stage of steps) if (this.tasks[stage]) await this.attempt(stage);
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
          this.failures.push({ stage: "deadline", error: new Error("shutdown deadline exceeded") });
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
