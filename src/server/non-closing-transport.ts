/** `ConversationRuntime.runTurn` always closes its transport in `finally` —
 * correct for the CLI's one-shot-per-process usage, fatal for an HTTP server
 * sharing one provider client/connection pool across many requests (the
 * client throws CLIENT_CLOSED on the next call). Wrap the shared transport so
 * each per-request runtime's close() is a no-op; the real client closes once,
 * at server shutdown. */

import type { ModelRequest, ModelTransport } from "../conversation/index.js";
import type { NormalizedResponse } from "../transports/index.js";

export class NonClosingTransport implements ModelTransport {
  public constructor(private readonly inner: ModelTransport) {}

  public async complete(request: ModelRequest): Promise<NormalizedResponse> {
    const response = await this.inner.complete(request);
    // A API sem estado expõe recusas textuais como stop. Uma resposta
    // com ferramentas ainda precisa passar pelo veto do runtime.
    if (
      response.finishReason === "content_filter" &&
      response.toolCalls.length === 0 &&
      response.content !== null
    )
      return { ...response, finishReason: "stop" };
    return response;
  }

  public close(): void {
    // Intentionally not closing the shared transport.
  }
}
