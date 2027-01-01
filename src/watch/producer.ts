import {
  ActivityId,
  projectActivityFact,
  type ActivityContext,
  type ActivityFact,
  type PublicActivity,
} from "./activity.js";

export interface ActivityProducerOptions {
  /** Recebe somente a projeção. O host deve enfileirar sem fazer E/S síncrona. */
  readonly publish: (event: PublicActivity) => unknown;
  readonly now?: () => number;
  readonly associateSession?: (context: ActivityContext) => ActivityContext;
  readonly onFailure?: (reason: ProducerFailure["reason"], rejected?: PublicActivity) => void;
}

type ProducerFailure = Readonly<{
  subject: "observation";
  phase: "unavailable";
  reason: "context" | "projection" | "publication" | "capacity";
}>;

// Inclui entregas sem confirmação. Uma promessa que nunca resolve não pode
// provocar crescimento ilimitado, mesmo que ninguém leia o diagnóstico.
const MAX_PENDING = 1024;

/** Uma origem por produtor compartilhado pelo host. O primeiro erro interrompe
 * apenas a observação. O diagnóstico local não depende do canal que falhou. */
export class ActivityProducer {
  readonly #origin = new ActivityId("origin");
  #seq = 0;
  #pending = 0;
  #failure: ProducerFailure | undefined;

  public constructor(private readonly options: ActivityProducerOptions) {}

  public get failure(): ProducerFailure | undefined {
    return this.#failure;
  }

  private fail(reason: ProducerFailure["reason"], rejected?: PublicActivity): void {
    if (this.#failure) return;
    this.#failure = Object.freeze({ subject: "observation", phase: "unavailable", reason });
    const { onFailure } = this.options;
    if (onFailure)
      queueMicrotask(() => {
        onFailure(reason, rejected);
      });
  }

  /** Também isola erros do host ao obter o turno e criar os vínculos. */
  public capture<T>(read: () => T): T | undefined {
    if (this.#failure) return undefined;
    try {
      return read();
    } catch {
      this.fail("context");
      return undefined;
    }
  }

  public emit(context: ActivityContext, fact: ActivityFact): void {
    if (this.#failure) return;
    try {
      const occurredAtMs = this.options.now === undefined ? Date.now() : this.options.now();
      const event = projectActivityFact(
        { origin: this.#origin, occurredAtMs, seq: this.#seq++ },
        this.options.associateSession?.(context) ?? context,
        fact,
      );
      if (event.subject === "observation") {
        this.fail("projection");
        return;
      }
      if (this.#pending >= MAX_PENDING) {
        this.fail("capacity", event);
        return;
      }
      // Só a cópia pública entra na fila. O observador não roda na pilha de
      // spawn/cancel, nem entre a admissão e a chamada do executor.
      this.enqueue(event);
    } catch {
      this.fail("projection");
    }
  }

  private enqueue(event: PublicActivity): void {
    this.#pending++;
    queueMicrotask(() => {
      void this.deliver(event);
    });
  }

  private async deliver(event: PublicActivity): Promise<void> {
    try {
      if (!this.#failure) {
        const { publish } = this.options;
        const accepted = publish(event);
        if (accepted === false || (await accepted) === false) this.fail("publication");
      }
    } catch {
      this.fail("publication");
    } finally {
      this.#pending--;
    }
  }
}
