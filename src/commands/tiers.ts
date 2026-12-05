import { existsSync, lstatSync } from "node:fs";
import { basename, join } from "node:path";
import { resolveCodexDefaultModel } from "../auth/codex.js";
import { resolveAuthRoute } from "../auth/credentials.js";
import { buildCatalog } from "../catalog/catalog.js";
import { terminalInput, TerminalInputError } from "../cli/terminal-io.js";
import { resolveCodexHome } from "../config/paths.js";
import type { OllamaStatus } from "../doctor/model.js";
import { CODEX_PROVIDER } from "../providers/registry.js";
import { publishTemplateFile, TemplateSaveError } from "../workflow/template-save.js";
import {
  EXECUTION_KEY,
  MODEL_TIERS,
  OPERATOR_TIERS_FILE,
  readTiers,
  TiersError,
} from "../workflow/tiers.js";
import { suggestTiers } from "../workflow/tiers-suggest.js";
import { detectChatProvider } from "./provider-detectado.js";

interface Terminal {
  readonly stderr: (value: string) => void;
  readonly readLine?: () => string | Promise<string>;
}

async function confirm(terminal: Terminal, proposal: string): Promise<boolean> {
  const input = terminalInput();
  try {
    terminal.stderr(proposal);
    if (!terminal.readLine) input.start();
    terminal.stderr("Create this file? [y/N] ");
    const answer = await (terminal.readLine ?? input.readLine)();
    return /^(y|yes)$/iu.test(answer.trim());
  } finally {
    input.close();
  }
}

interface Result {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function unavailable(reason: string): Result {
  return { code: 2, stdout: "", stderr: `not written: ${reason} — check with lohra models\n` };
}

export async function runTiers(options: {
  readonly action: string;
  readonly noInput: boolean;
  readonly yes?: boolean;
  readonly terminal?: Terminal;
  readonly home: string;
  /** Validated alongside home, before the CLI loads additional variables from .env. */
  readonly profile?: string | null;
  readonly environment: Record<string, string>;
  readonly probeOllama: () => Promise<OllamaStatus>;
}): Promise<Result> {
  const path = join(options.home, OPERATOR_TIERS_FILE);
  if (options.action === "list") {
    const tiers = readTiers(path);
    if (tiers instanceof TiersError) {
      return { code: 1, stdout: "", stderr: `${tiers.message}\n` };
    }
    if (Object.keys(tiers).length === 0) {
      return existsSync(path)
        ? {
            code: 1,
            stdout: "",
            stderr: `${path} — exists but no tier (small/medium/big) is configured\n`,
          }
        : {
            code: 0,
            stdout: `${path} — not configured (a node's own model decides)\ncreate one from the real catalog: lohra tiers suggest\n`,
            stderr: "",
          };
    }
    const lines: string[] = [];
    for (const name of MODEL_TIERS) {
      const tier = tiers[name];
      if (tier)
        lines.push(
          `${name}: ${[tier.provider, tier.model, tier.effort].filter(Boolean).join("/")}`,
        );
    }
    // Issue #987: the tier a node or sub-agent with no model of its own falls to.
    if (tiers.execution !== undefined) lines.push(`${EXECUTION_KEY}: ${tiers.execution}`);
    return { code: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
  }
  if (options.action !== "suggest")
    return { code: 2, stdout: "", stderr: `lohra tiers: unknown action '${options.action}'\n` };
  const { environment, home } = options;
  const route = resolveAuthRoute(home);
  if (route.error) return unavailable(route.error);
  const subscription = route.mode === "subscription";
  const { provider, detail } = subscription
    ? { provider: CODEX_PROVIDER.name, detail: null }
    : detectChatProvider(environment);
  if (!provider) return unavailable(detail ?? "no provider configured");
  const model = subscription ? resolveCodexDefaultModel(resolveCodexHome(environment)) : null;
  const catalog = await buildCatalog({
    environment,
    providers: [provider],
    subscriptionActive: subscription,
    ...(model === null ? {} : { subscriptionModel: model }),
    probeOllama: options.probeOllama,
  });
  const entry = catalog.get(provider);
  if (!entry || entry.source === "skipped" || entry.source === "error" || !entry.models.length)
    return unavailable(`${provider}: ${entry?.detail || "catalog unavailable"}`);

  const tiers = suggestTiers(entry);
  const lines = MODEL_TIERS.map((name) => {
    const tier = tiers[name];
    return `${name}: ${tier?.model ? `${provider}/${tier.model}` : "no suitable model"}`;
  });
  const profile = options.profile ? ` --profile ${options.profile}` : "";
  const list = `lohra tiers list${profile}`;
  const proposal = `Proposed tiers for ${provider} (${path})\n${lines.join("\n")}\n`;
  let stdout = proposal;
  const existing = (): Result => ({
    code: options.noInput ? 0 : 2,
    stdout: `${stdout}not written: ${path} already exists — inspect with ${list}\n`,
    stderr: "",
  });
  if (lstatSync(path, { throwIfNoEntry: false })) return existing();
  if (MODEL_TIERS.some((name) => !tiers[name]))
    return {
      code: 2,
      stdout,
      stderr: `not written: incomplete proposal — check lohra models --provider ${provider}\n`,
    };
  if (options.noInput)
    return {
      code: 0,
      stdout: `${stdout}preview only — create with lohra tiers suggest${profile} --yes\n`,
      stderr: "",
    };
  if (!options.yes) {
    if (!options.terminal)
      return {
        code: 2,
        stdout,
        stderr: "not written: no terminal to confirm — rerun with --yes\n",
      };
    stdout = ""; // The prompt must show the proposal even if stdout is redirected.
    try {
      if (!(await confirm(options.terminal, proposal)))
        return { code: 0, stdout: "not written: declined\n", stderr: "" };
    } catch (error) {
      if (!(error instanceof TerminalInputError)) throw error;
      return { code: 2, stdout, stderr: `not written: ${error.message}\n` };
    }
  }
  // Same create-once fence as workflow_save. The exclusive hard link, not
  // the earlier check for the prompt, arbitrates concurrent publishers.
  try {
    const { warning } = publishTemplateFile(
      home,
      basename(path, ".json"),
      `${JSON.stringify(tiers, null, 2)}\n`,
    );
    return {
      code: 0,
      stdout: `${stdout}created ${path} — inspect with ${list}\n`,
      stderr: warning ? `${warning}\n` : "",
    };
  } catch (error) {
    if (error instanceof TemplateSaveError && lstatSync(path, { throwIfNoEntry: false }))
      return existing();
    throw new Error(`could not create ${path}`, { cause: error });
  }
}
