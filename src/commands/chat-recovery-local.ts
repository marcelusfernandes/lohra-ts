import { isDeepStrictEqual } from "node:util";

import { chatIntentDeadline, chatWriteRoot } from "../state/chat-intent.js";
import { SupervisionError } from "../state/chat-supervision-profile.js";
import type { ChatSupervisionResources } from "../state/chat-supervision-budget.js";
import type { ChatSupervisionContext } from "../state/chat-supervision.js";
import { readBoundChatIntent } from "./chat-recovery-context.js";
import { verifiedFile } from "./chat-recovery-file.js";
import { prepareVerification, verificationSource } from "./chat-verification.js";

function object(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function prepare(cwd: string, source: string) {
  try {
    const input = verificationSource(cwd, source);
    const { data } = input;
    if (
      !object(data) ||
      Object.keys(data).length !== 3 ||
      !Object.hasOwn(data, "artifact") ||
      !Object.hasOwn(data, "args") ||
      !Array.isArray(data.checks)
    )
      throw new SupervisionError("LOCAL_CONTRACT");
    const verifier = prepareVerification(cwd, input, data);
    if (verifier.kind !== "file") throw new SupervisionError("LOCAL_CONTRACT");
    const fields = new Set<unknown>(
      (data.checks as readonly unknown[]).map((rule) => (object(rule) ? rule.field : undefined)),
    );
    return { contract: input.receipt, verifier, fields };
  } catch {
    throw new SupervisionError("LOCAL_CONTRACT");
  }
}

export function localRecoveryCheck(
  scope: ChatSupervisionContext,
  source: string,
  checkTime: (deadlineMs: number) => void,
) {
  const { cwd } = scope;
  return ({ lease, deadlineMs }: ChatSupervisionResources, taskId: string) => {
    checkTime(deadlineMs);
    const { contract, verifier, fields } = prepare(cwd, source);
    const context = scope.observe();
    if (context?.contractDigest !== contract.digest) throw new SupervisionError("EVIDENCE");
    try {
      const raw = lease.supervisionReceipt(taskId);
      const file = verifiedFile(raw);
      const state = readBoundChatIntent(
        lease,
        taskId,
        {
          cwd,
          rootIdentity: chatWriteRoot(cwd).rootIdentity,
          contractDigest: verifier.contractDigest,
          reread: false,
        },
        raw,
      );
      if (state.status !== "pending" || file.reread || file.compound || file.blocked)
        throw new SupervisionError("EVIDENCE");
      const validUntil = Math.min(deadlineMs, chatIntentDeadline(state.intent));
      verifier.record(file, "reconciled");

      function confirmResult() {
        // The loader applies the same strict JSON parser to the contract and
        // the result. Reject fields whose value the declared rules can't prove.
        try {
          const result = verificationSource(cwd, file.target);
          if (
            !isDeepStrictEqual(result.receipt, {
              target: file.target,
              digest: file.digest,
              identity: file.identity,
            }) ||
            !object(result.data) ||
            Object.keys(result.data).length !== fields.size ||
            Object.keys(result.data).some((key) => !fields.has(key)) ||
            verifier.check("final")
          )
            throw new SupervisionError("LOCAL_RESULT");
          if (
            !isDeepStrictEqual(verificationSource(cwd, source).receipt, contract) ||
            !isDeepStrictEqual(scope.observe(), context)
          )
            throw new SupervisionError("EVIDENCE");
        } catch (error) {
          if (error instanceof SupervisionError) throw error;
          throw new SupervisionError("EVIDENCE");
        }
        checkTime(validUntil);
      }

      confirmResult();
      return confirmResult;
    } catch (error) {
      if (error instanceof SupervisionError) throw error;
      throw new SupervisionError("EVIDENCE");
    }
  };
}
