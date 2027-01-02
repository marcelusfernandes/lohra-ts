import { chatProgress, type ModelRequest, type TurnNoticesPort } from "../conversation/types.js";

export const limitedCommandAdvice =
  "After final edit, copy the test literal from the request into terminal.command unchanged " +
  "(no added prefix, chain or wrapper). Run as a separate effect in chat dir (cwd if needed). " +
  "Ask the operator first if no literal or unsure it ran. Save one for the test. " +
  "Admitted effects count, failures too. Free local reads.";

export const limitedFileAdvice =
  "Inspect inputs first with read_file. Report missing inputs. " +
  "Use write_file separately for the exact requested relative path, never terminal. " +
  "If rejected, reread and correct only that file (up to 3 proposals). " +
  "Terminal and writes count if admitted, even when they fail. " +
  "Local reads and pre-admission refusals cost no actions. Save one for the write.";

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
    const copy = { ...request, messages };
    // O canal da tentativa é não enumerável; redefina-o na cópia para o
    // modelo principal ainda registrar o consumo da falha (#1237).
    const attempt = request[chatProgress];
    return attempt === undefined
      ? copy
      : Object.defineProperty(copy, chatProgress, { value: attempt });
  }
}
