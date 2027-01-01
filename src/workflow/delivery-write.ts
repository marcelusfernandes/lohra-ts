import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";

import type { ChildToolDispatch } from "../orchestration/core.js";
import { checkedDestination, observeFileWrite } from "../tools/filesystem.js";
import { contentHash } from "./cache.js";
import type { DeliveryRequest, DeliveryWrite } from "./runtime.js";

function version(file: BigIntStats): string {
  return contentHash(
    "file-v1",
    ...[file.dev, file.ino, file.birthtimeNs, file.ctimeNs, file.mtimeNs, file.size].map(String),
  );
}

export function currentVersion(path: string): string | null {
  const file = checkedDestination(process.cwd(), path).previous;
  return file ? version(file) : null;
}

// Uma nova execução do runner (inclusive após correção de schema) recebe
// outro dispatcher. Uma resposta tardia conserva o turno em que começou.
export class DeliveryAttempt {
  private turn = 0;
  private sequence = 0;
  private written: DeliveryWrite | undefined;

  constructor(private readonly request: DeliveryRequest) {}

  wrap(dispatch: ChildToolDispatch, subId: string): ChildToolDispatch {
    const turn = ++this.turn;
    this.written = undefined;
    return async (name, args) => {
      const { path, nonce } = this.request;
      if (name !== "write_file" || args.path !== path || typeof args.content !== "string")
        return dispatch(name, args);
      const content = args.content;
      let physical: string | undefined;
      let sequence = 0;
      const release = observeFileWrite(args, (stat) => {
        if (turn !== this.turn) return;
        sequence = ++this.sequence;
        this.written = undefined;
        physical = version(stat);
      });
      try {
        const result = await dispatch(name, args);
        if (physical && turn === this.turn && sequence === this.sequence) {
          const envelope = JSON.parse(result) as Record<string, unknown>;
          if (
            envelope.ok === true &&
            envelope.path === path &&
            envelope.bytes_written === Buffer.byteLength(content)
          )
            this.written = Object.freeze({
              subId,
              turn,
              nonce,
              physical,
              sha256: createHash("sha256").update(content).digest("hex"),
            });
        }
        return result;
      } finally {
        release();
      }
    };
  }

  get write(): DeliveryWrite | undefined {
    return this.written;
  }
}
