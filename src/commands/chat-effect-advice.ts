import type { ModelRequest, TurnNoticesPort } from "../conversation/types.js";

export const limitedCommandAdvice =
  "Only the exact acceptance test command in the operator's request proves the final delivered version. " +
  "It must pass in the chat's working directory, separately from other actions that have effects. " +
  "If the request does not specify the literal command, ask the operator. " +
  "Each admission counts. Save one for the test.";

export const limitedFileAdvice =
  "Read inputs with read_file first. Report missing inputs instead of guessing. " +
  "Use write_file for the exact requested relative path in a separate call, never terminal. " +
  "If rejected, reread inputs and correct only that file (at most 3 proposals). " +
  "Each admission counts. Save one for the write.";

export class ChatEffectAdvice {
  #slot?: { readonly prefix: string; readonly limit: number };
  #used: number | undefined;

  claim(
    port: TurnNoticesPort,
    input: string,
    advice: string,
    limit: number,
  ): TurnNoticesPort["claim"] {
    return (sessionId) => {
      const claim = port.claim(sessionId);
      const prefix = [claim.overlay, advice + " Effects remaining: "].filter(Boolean).join("\n\n");
      this.#slot = { prefix: input + "\n\n" + prefix, limit };
      // The existing compaction preflight counts this reservation. Every
      // forwarded update has exactly the same length as the reserved text.
      return { ...claim, overlay: prefix + String(limit) + "." };
    };
  }

  // Only regular calls arm this immediately before dispatch. A summary may
  // use the same transport, but runs before the hook.
  prepare(used: number): void {
    if (this.#slot) this.#used = used;
  }

  forRequest(request: ModelRequest): ModelRequest {
    const slot = this.#slot;
    const used = this.#used;
    this.#used = undefined;
    if (!slot || used === undefined || used === 0) return request;

    const digits = String(slot.limit);
    const expected = slot.prefix + digits + ".";
    const index = request.messages.findLastIndex(({ role }) => role === "user");
    const message = request.messages[index];
    if (message?.content !== expected) throw new Error("CHAT_EFFECT_ADVICE_MESSAGE_MISSING");
    const updated = String(Math.max(0, slot.limit - used)) + ".";
    const messages = request.messages.slice();
    messages[index] = { ...message, content: slot.prefix + updated.padEnd(digits.length + 1) };
    return { ...request, messages };
  }
}
