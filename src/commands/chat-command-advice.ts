import type { TurnNoticesPort } from "../conversation/types.js";

// The operator request supplies the command. This notice only states the rules
// and has no access to the private verification contract.
export const commandDeliveryAdvice =
  "Lohra acceptance check: Only the exact acceptance test command in the operator's request can verify the final delivered version. " +
  "The test must succeed in the chat's working directory. Submit it separately from other actions that have effects. " +
  "If the request does not specify the literal command, ask the operator for it. Respect tool refusals and limits.";

export function claimWithAdvice(port: TurnNoticesPort, advice: string): TurnNoticesPort["claim"] {
  return (sessionId) => {
    const claim = port.claim(sessionId);
    return { ...claim, overlay: [claim.overlay, advice].filter(Boolean).join("\n\n") };
  };
}
