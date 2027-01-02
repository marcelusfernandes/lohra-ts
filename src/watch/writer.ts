import Database from "better-sqlite3";
import { projectionOrigin, type PublicActivity } from "./activity.js";
import {
  ActivityStore,
  ActivityStoreBusyError,
  ActivityStoreError,
  LEASE_MS,
  MAX_BATCH,
  type ActivityFault,
  type ActivityStoreOptions,
} from "./store.js";

interface Pending {
  readonly event: PublicActivity;
  readonly resolve: (accepted: boolean) => void;
}

// Cinco esperas, 155 ms agendados no total, em vez de bloquear no SQLite.
const RETRY_DELAYS_MS = [5, 10, 20, 40, 80] as const;

/** Receptor opcional do ActivityProducer. Nunca agenda nova execução de uma
 * ação nem aguarda leitores. A falha definitiva encerra esta via de observação. */
export class ActivityWriter {
  readonly #capacity: number;
  readonly #queue: Pending[] = [];
  #failure: ActivityFault | undefined;
  #rejected: PublicActivity | undefined;
  #store: ActivityStore | undefined;
  #db: Database.Database | undefined;
  #timer: NodeJS.Timeout | undefined;
  #scheduled: NodeJS.Immediate | undefined;
  #retry: NodeJS.Timeout | undefined;
  #retryIndex = 0;
  #closing: Promise<void> | undefined;
  #finishClose: (() => void) | undefined;
  #started = false;
  #renew = false;

  public constructor(path: string, options: ActivityStoreOptions & { readonly capacity?: number }) {
    this.#capacity = options.capacity ?? MAX_BATCH;
    if (!Number.isSafeInteger(this.#capacity) || this.#capacity < 1 || this.#capacity > MAX_BATCH) {
      this.fail("capacity");
      return;
    }
    try {
      // Não alterar o timeout nem o ciclo de vida da conexão do chat.
      this.#db = new Database(path, { fileMustExist: true, timeout: 0 });
      this.#db.defaultSafeIntegers(true);
      this.#store = new ActivityStore(this.#db, options);
      const interval = Math.max(1, Math.floor((options.leaseMs ?? LEASE_MS) / 3));
      this.#timer = setInterval(() => {
        this.pulse();
      }, interval).unref();
    } catch (error) {
      this.fail(error instanceof ActivityStoreError ? error.reason : "storage");
      this.close();
    }
  }

  public get failure(): ActivityFault | undefined {
    return this.#failure;
  }

  public publish = (event: PublicActivity): Promise<boolean> => {
    if (this.#closing || this.#failure) return Promise.resolve(false);
    if (!projectionOrigin(event)) {
      this.fail("projection");
      return Promise.resolve(false);
    }
    if (this.#queue.length >= this.#capacity) {
      this.stopAtCapacity(event);
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      this.#queue.push({ event, resolve });
      this.cancelRenewal();
      if (!this.#retry)
        this.#scheduled ??= setImmediate(() => {
          this.flush();
        });
    });
  };

  private pulse(): void {
    if (!this.#started || this.#failure || this.#closing || this.#retry) return;
    // Uma publicação pendente já renova a posse na própria transação.
    this.#renew = this.#queue.length === 0;
    this.flush();
  }

  private cancelRenewal(): void {
    if (!this.#renew) return;
    // O tempo consumido pela renovação pertence apenas a ela.
    this.#renew = false;
    clearTimeout(this.#retry);
    this.#retry = undefined;
    this.#retryIndex = 0;
  }

  private fail(reason: ActivityFault): void {
    this.#failure ??= reason;
    clearInterval(this.#timer);
  }

  private stopAtCapacity(event: PublicActivity): void {
    this.#rejected = event;
    this.fail("capacity");
  }

  private write(operation: () => void, failed: (reason: ActivityFault) => void): boolean {
    try {
      operation();
    } catch (error) {
      const delay = RETRY_DELAYS_MS[this.#retryIndex];
      if (error instanceof ActivityStoreBusyError && delay !== undefined) {
        this.#retryIndex++;
        this.#retry = setTimeout(() => {
          this.#retry = undefined;
          this.flush();
        }, delay);
        return false;
      }
      failed(error instanceof ActivityStoreError ? error.reason : "storage");
    }
    this.#retryIndex = 0;
    return true;
  }

  private appendPending(): boolean {
    let accepted = false;
    const finished = this.write(
      () => {
        if (!this.#store) throw new ActivityStoreError("storage");
        this.#store.append(this.#queue.map(({ event }) => event));
        this.#started = true;
        accepted = true;
      },
      (reason) => {
        if (this.#rejected) this.#failure = reason;
        this.#rejected = undefined;
        this.fail(reason);
      },
    );
    if (finished) {
      for (const item of this.#queue.splice(0)) item.resolve(accepted);
    }
    return finished;
  }

  private recordGap(): void {
    const rejected = this.#rejected;
    this.#rejected = undefined;
    if (!rejected) return;
    try {
      // Uma tentativa fora da fila. A confirmação do lote gravado continua
      // valendo mesmo se o aviso não puder entrar no histórico.
      if (!this.#store) throw new ActivityStoreError("storage");
      this.#store.recordQueueGap(rejected);
    } catch (error) {
      this.#failure = error instanceof ActivityStoreError ? error.reason : "storage";
    }
  }

  private flush(): void {
    clearImmediate(this.#scheduled);
    this.#scheduled = undefined;
    // A fila conserva o mesmo prefixo de eventos até o commit ou a recusa.
    // Novas entregas contam contra a mesma capacidade durante a espera.
    if (this.#queue.length > 0 && !this.appendPending()) return;
    this.recordGap();
    if (this.#renew) {
      if (
        !this.#closing &&
        !this.#failure &&
        !this.write(
          () => this.#store?.heartbeat(),
          (reason) => {
            this.fail(reason);
          },
        )
      )
        return;
      this.#renew = false;
      this.#retryIndex = 0;
    }
    if (this.#closing) this.release();
  }

  public close(rejectedByProducer?: PublicActivity): void {
    void this.closeAndDrain(rejectedByProducer);
  }

  public closeAndDrain(rejectedByProducer?: PublicActivity): Promise<void> {
    if (this.#closing) return this.#closing;
    if (!this.#failure && rejectedByProducer) this.stopAtCapacity(rejectedByProducer);
    this.#closing = new Promise((resolve) => {
      this.#finishClose = resolve;
    });
    clearInterval(this.#timer);
    this.cancelRenewal();
    if (!this.#retry) this.flush();
    return this.#closing;
  }

  private release(): void {
    if (
      !this.write(
        () => this.#store?.close(),
        (reason) => {
          this.fail(reason);
        },
      )
    )
      return;
    try {
      this.#db?.close();
    } catch {
      this.fail("storage");
    } finally {
      this.#finishClose?.();
      this.#finishClose = undefined;
    }
  }
}
