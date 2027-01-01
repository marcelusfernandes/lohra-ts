import Database from "better-sqlite3";
import { projectionOrigin, type PublicActivity } from "./activity.js";
import {
  ActivityStore,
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

/** Receptor opcional do ActivityProducer. Nunca agenda nova execução de uma
 * ação nem aguarda leitores. A primeira falha encerra esta via de observação. */
export class ActivityWriter {
  readonly #capacity: number;
  readonly #queue: Pending[] = [];
  #failure: ActivityFault | undefined;
  #rejected: PublicActivity | undefined;
  #store: ActivityStore | undefined;
  #db: Database.Database | undefined;
  #timer: NodeJS.Timeout | undefined;
  #scheduled: NodeJS.Immediate | undefined;
  #closed = false;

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
    if (this.#closed || this.#failure) return Promise.resolve(false);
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
      this.#scheduled ??= setImmediate(() => {
        this.flush();
      });
    });
  };

  #started = false;
  private pulse(): void {
    if (!this.#started || this.#failure) return;
    try {
      this.#store?.heartbeat();
    } catch (error) {
      this.fail(error instanceof ActivityStoreError ? error.reason : "storage");
    }
  }

  private fail(reason: ActivityFault): void {
    this.#failure ??= reason;
    clearInterval(this.#timer);
  }

  private stopAtCapacity(event: PublicActivity): void {
    this.#rejected = event;
    this.fail("capacity");
  }

  private flush(): void {
    clearImmediate(this.#scheduled);
    this.#scheduled = undefined;
    const rejected = this.#rejected;
    this.#rejected = undefined;
    if (this.#queue.length === 0 && !rejected) return;
    const pending = this.#queue.splice(0);
    let accepted = false;
    try {
      if (!this.#store) throw new ActivityStoreError("storage");
      if (pending.length > 0) {
        this.#store.append(pending.map((item) => item.event));
        this.#started = true;
        accepted = true;
      }
      // Uma tentativa fora da fila. Se falhar, a confirmação do lote gravado
      // continua valendo e o motivo local indica por que o aviso ficou ausente.
      if (rejected) this.#store.recordQueueGap(rejected);
    } catch (error) {
      const reason = error instanceof ActivityStoreError ? error.reason : "storage";
      if (rejected) this.#failure = reason;
      else this.fail(reason);
    }
    for (const item of pending) item.resolve(accepted);
  }

  public close(rejectedByProducer?: PublicActivity): void {
    if (this.#closed) return;
    if (!this.#failure && rejectedByProducer) this.stopAtCapacity(rejectedByProducer);
    this.#closed = true;
    clearInterval(this.#timer);
    this.flush();
    try {
      this.#store?.close();
    } catch {
      this.fail("storage");
    } finally {
      this.#db?.close();
    }
  }
}
