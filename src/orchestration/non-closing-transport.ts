import { isProxy } from "node:util/types";

import { ContinuationDenied } from "../conversation/errors.js";
import { SteerInterrupt } from "../conversation/interrupt-events.js";
import { chatProgress, type ModelRequest, type ModelTransport } from "../conversation/types.js";
import type { NormalizedResponse } from "../transports/index.js";

// O adaptador fornece dados próprios. Não execute getters nem
// armadilhas de proxy para decidir se há uma medição.
function hasUsage(response: unknown): boolean {
  if (typeof response !== "object" || response === null || isProxy(response)) return false;
  const usage = Object.getOwnPropertyDescriptor(response, "usage");
  return !!usage && Object.hasOwn(usage, "value") && usage.value != null;
}

function wasSteered(reason: unknown): boolean {
  return (
    typeof reason === "object" &&
    reason !== null &&
    !isProxy(reason) &&
    Object.getPrototypeOf(reason) === SteerInterrupt.prototype
  );
}

/**
 * Wraps a ModelTransport whose underlying client is owned by something
 * other than this turn — a ClientPool entry, or the parent session's own
 * client when a child inherits the default provider — and turns close()
 * into a no-op.
 *
 * ConversationRuntime.runTurn() unconditionally calls transport.close() in
 * its finally block, and every ModelTransport in this codebase
 * (ChatCompletionsModel, AnthropicMessagesModel, ResponsesModel) forwards
 * that straight to the underlying SDK client's own close(). That's correct
 * for the parent's one-transport-per-process-invocation lifecycle, but
 * wrong for a child: each of the child's turns (the initial spawn, plus any
 * steer-driven resurrection) constructs its own ConversationRuntime
 * instance, so without this wrapper every turn after the first would call
 * complete() on an already-closed client. The pool, not any single turn,
 * is what decides when the underlying client actually closes.
 */
export class NonClosingTransport implements ModelTransport {
  private missingUsage = false;

  public constructor(private readonly inner: ModelTransport) {}

  // Uma instância por turno. A soma conserva os tokens conhecidos mesmo
  // quando falta a medição de uma das chamadas, inclusive a de compactação.
  public get usageIncomplete(): boolean {
    return this.missingUsage;
  }

  public complete(request: ModelRequest): Promise<NormalizedResponse> {
    const pending = this.inner.complete(request);
    // Registre a medição antes de o runtime aguardar a promessa original.
    // Repassar a resposta a outra promessa leria "then" uma segunda vez.
    void pending.then(
      (response) => {
        if (!hasUsage(response)) this.missingUsage = true;
      },
      (error: unknown) => {
        // Use a mesma evidência de envio do turno. A reorientação antes
        // da primeira tentativa mantém intacta a medição já observada.
        const submitted = ContinuationDenied.is(error)
          ? error.submitted
          : request[chatProgress]?.submitted;
        if (submitted === false && wasSteered(request.signal.reason)) return;
        this.missingUsage = true;
      },
    );
    return pending;
  }

  public close(): void {
    // Deliberately does not call this.inner.close().
  }
}
