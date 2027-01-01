interface Admission<T> {
  readonly signal: AbortSignal;
  readonly queued: () => void;
  readonly cancelled: () => T;
}

/**
 * Semáforo FIFO. O registro já aceita orientação e coleta enquanto a tarefa
 * espera vaga. Só quem recebeu a vaga precisa devolvê-la.
 */
export class ConcurrencyGate {
  private active = 0;
  private readonly waiters = new Set<() => void>();

  public constructor(private readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error(`ConcurrencyGate limit must be a positive integer, got ${String(limit)}`);
    }
  }

  public async run<T>(task: () => Promise<T>, admission?: Admission<T>): Promise<T> {
    const acquired = await this.acquire(admission);
    try {
      // Mesmo com vaga imediata, cancel() pode ter ocorrido durante o await.
      if (admission?.signal.aborted) return admission.cancelled();
      return await task();
    } finally {
      if (acquired) this.release();
    }
  }

  private acquire(admission?: Admission<unknown>): Promise<boolean> {
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve(true);
    }
    admission?.queued();
    const signal = admission?.signal;
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const cancel = (): void => {
        this.waiters.delete(admit);
        resolve(false);
      };
      const admit = (): void => {
        signal?.removeEventListener("abort", cancel);
        this.waiters.delete(admit);
        this.active += 1;
        resolve(true);
      };
      this.waiters.add(admit);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }

  private release(): void {
    this.active -= 1;
    const next = this.waiters.values().next();
    if (!next.done) next.value();
  }
}
