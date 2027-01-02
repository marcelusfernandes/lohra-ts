import type { TurnNoticesPort } from "../conversation/types.js";

// The operator request supplies the command. This notice only states the rules
// and has no access to the private verification contract.
export const commandDeliveryAdvice =
  "After the final edit, the exact acceptance test command in the operator's request must pass as a separate effect. " +
  "Copy it unchanged into the terminal.command field (no added prefix, chain or wrapper). " +
  "Use the chat directory (set cwd if needed). If no literal, ask the operator for it. " +
  "If unsure it ran, ask before retrying. Respect refusals and limits.";

export function claimWithAdvice(port: TurnNoticesPort, advice: string): TurnNoticesPort["claim"] {
  return (sessionId) => {
    const claim = port.claim(sessionId);
    return { ...claim, overlay: [claim.overlay, advice].filter(Boolean).join("\n\n") };
  };
}
