import { createHash } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { resolve } from "node:path";

import type { CliIo } from "../cli.js";
import { SUPERVISE_ACTIONS, SUPERVISE_SPEC } from "../cli/arg-spec.js";
import { parseCommand, renderHelp } from "../cli/arg-validation.js";
import { applyEnvFile } from "../config/env-file.js";
import { resolvePaths } from "../config/paths.js";
import { validSessionId } from "../learn/inbox.js";
import {
  changeChatSupervision,
  inspectChatSupervision,
  type ChatSupervisionChange,
  type ChatSupervisionContext,
} from "../state/chat-supervision.js";
import { chatWriteRoot } from "../state/chat-intent.js";
import { verificationSource } from "./chat-verification.js";
import { maxWaitMs, runLocalSupervision } from "./supervise-local.js";

const usage = {
  banner: "usage: lohra supervise <status|enable|pause|cancel|revoke|run> [options]\n",
};
const summary = "Inspect recovery eligibility, record decisions, or confirm a local result.";
const referencePattern = /^[a-f0-9]{64}(?:\.[a-f0-9]{64})?$/u;
const revisionPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const errors = new Set([
  "CHAT_SESSION_BUSY",
  "CHAT_SUPERVISION_STATE",
  "CHAT_SUPERVISION_STALE",
  "CHAT_SUPERVISION_EVIDENCE",
  "CHAT_SUPERVISION_CANCELLED",
  "CHAT_SUPERVISION_INVALID",
  "CHAT_SUPERVISION_PROFILE_ROOT",
]);
const profileRootHelp =
  "The state database is in the task root. Use manual recovery for this task or use separate directories for future tasks.";

function observe(
  cwd: string,
  source: string | undefined,
): ReturnType<ChatSupervisionContext["observe"]> {
  try {
    const { root, rootIdentity } = chatWriteRoot(cwd);
    const permissions = () => {
      accessSync(root, constants.R_OK | constants.X_OK);
      const { mode, uid, gid, ctimeNs } = statSync(root, { bigint: true });
      return [mode, uid, gid, ctimeNs].join(":");
    };
    const before = permissions();
    const file = source === undefined ? undefined : verificationSource(cwd, source);
    if (before !== permissions() || chatWriteRoot(cwd).rootIdentity !== rootIdentity)
      return undefined;
    return {
      contractDigest: file?.receipt.digest ?? null,
      contextIdentity: createHash("sha256")
        .update(JSON.stringify([rootIdentity, before, file?.receipt.identity ?? null]))
        .digest("hex"),
    };
  } catch {
    return undefined;
  }
}

const positive = (value: number) => Number.isSafeInteger(value) && value > 0;

const runUsage = {
  banner:
    "usage: lohra supervise run --session ID --task REF --revision REV --verify FILE --confirm-local-result [options]\n",
};
const runSpec = {
  ...SUPERVISE_SPEC,
  flags: SUPERVISE_SPEC.flags.filter(
    ({ name }) => !["--minutes", "--restarts", "--tokens"].includes(name),
  ),
};

export function runSupervise(args: readonly string[], io: CliIo): 0 | 1 | 2 | Promise<0 | 1> {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    io.stdout(renderHelp(usage, SUPERVISE_SPEC, summary));
    return 0;
  }
  if (args.length === 2 && args[0] === "run" && (args[1] === "--help" || args[1] === "-h")) {
    io.stdout(renderHelp(runUsage, runSpec, "Confirm a previously written local result."));
    return 0;
  }
  const parsed = parseCommand(SUPERVISE_SPEC, args);
  const format = args.slice(0, args.indexOf("--") < 0 ? args.length : args.indexOf("--"));
  const json =
    parsed.options.has("--json") ||
    (parsed.error !== null && format.some((arg) => /^--j(?:s(?:o(?:n)?)?)?$/u.test(arg)));
  const fail = (error: string, code: 1 | 2, read = false): 1 | 2 => {
    if (json)
      io.stdout(JSON.stringify({ ...(read ? { availability: "read_failed" } : {}), error }) + "\n");
    io.stderr(error + "\n");
    if (!json && error === "CHAT_SUPERVISION_PROFILE_ROOT") io.stderr(profileRootHelp + "\n");
    return code;
  };
  const invalid = () => fail("CHAT_SUPERVISION_INVALID_ARGUMENTS", 2);
  const value = (option: string): string | undefined => {
    const optionValue = parsed.options.get(option);
    return typeof optionValue === "string" ? optionValue : undefined;
  };
  const action = SUPERVISE_ACTIONS.find((candidate) => candidate === parsed.positionals[0]);
  const sessionId = value("--session");
  const reference = value("--task");
  const revision = value("--revision");
  const source = value("--verify");
  const limitNames = ["--minutes", "--restarts", "--tokens"];
  const confirm = parsed.options.has("--confirm-local-result");
  const waiting = parsed.options.has("--wait-ms");
  const waitMs = Number(value("--wait-ms") ?? 0);
  if (
    parsed.error ||
    parsed.extras.length ||
    !action ||
    !sessionId ||
    !validSessionId(sessionId) ||
    (reference !== undefined && !referencePattern.test(reference)) ||
    (action === "status" ? revision !== undefined : !reference || revision === undefined) ||
    (revision !== undefined && revision !== "none" && !revisionPattern.test(revision)) ||
    (action !== "enable" && limitNames.some((name) => parsed.options.has(name))) ||
    (action === "run"
      ? !confirm || !source || !Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > maxWaitMs
      : confirm || waiting)
  )
    return invalid();

  let change: ChatSupervisionChange | undefined;
  const expectedRevision = revision === undefined || revision === "none" ? null : revision;
  if (action === "enable") {
    const minutes = Number(value("--minutes"));
    const deadlineMs = Date.now() + minutes * 60_000;
    const maxRestarts = Number(value("--restarts"));
    const maxTokens = Number(value("--tokens"));
    if (![minutes, deadlineMs, maxRestarts, maxTokens].every(positive)) return invalid();
    change = { action, expectedRevision, limits: { deadlineMs, maxRestarts, maxTokens } };
  } else if (action !== "status" && action !== "run") {
    change = { action, expectedRevision };
  }

  const environment = { ...io.environment };
  const profile = value("--profile");
  if (profile !== undefined) environment.LOHRA_PROFILE = profile;
  let envFile: string;
  try {
    envFile = resolvePaths(environment).envFile;
  } catch {
    return fail("CHAT_SUPERVISION_INVALID_PROFILE", 2);
  }
  try {
    applyEnvFile(envFile, environment);
    resolvePaths(environment);
  } catch {
    return fail("CHAT_SUPERVISION_ENV_READ_FAILED", 1, action === "status");
  }

  const cwd = resolve(io.cwd ?? process.cwd());
  const scope = { sessionId, cwd, observe: () => observe(cwd, source) };
  if (action === "run" && source && reference)
    return runLocalSupervision(
      environment,
      { ...scope, reference },
      {
        revision: expectedRevision,
        source,
        waitMs,
        json,
      },
      io,
    );
  try {
    const report =
      change && reference
        ? { decision: changeChatSupervision(environment, { ...scope, reference }, change) }
        : inspectChatSupervision(environment, { ...scope, ...(reference ? { reference } : {}) });

    if (json) io.stdout(JSON.stringify(report) + "\n");
    else {
      const lines = [
        ...("availability" in report ? ["Eligibility: " + report.availability] : []),
        ...("task" in report && report.task ? ["Task reference: " + report.task] : []),
        ...("reason" in report
          ? [
              report.reason === "profile_root"
                ? profileRootHelp
                : "The current profile snapshot could not be confirmed.",
            ]
          : []),
        ...("local_result" in report
          ? ["Local result: confirmed", "Attempt: " + report.local_result.attempt]
          : []),
        "Decision: " + report.decision.status,
        "Revision: " + ("revision" in report.decision ? report.decision.revision : "none"),
      ];
      if (report.decision.status === "enabled") {
        const { deadlineMs, maxRestarts, maxTokens } = report.decision.limits;
        lines.push(
          `Limits: ${String(maxRestarts)} restarts, ${String(maxTokens)} tokens, deadline ${String(deadlineMs)}`,
        );
      } else if (report.decision.status === "blocked") {
        lines.push("Reason: " + report.decision.reason);
      }
      io.stdout(lines.join("\n") + "\n");
    }
    return 0;
  } catch (cause) {
    const error =
      cause instanceof Error && errors.has(cause.message)
        ? cause.message
        : "CHAT_SUPERVISION_STATE";
    return fail(error, 1, action === "status" && error === "CHAT_SUPERVISION_STATE");
  }
}
