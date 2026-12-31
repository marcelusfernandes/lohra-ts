import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { codexModelRemedy } from "../auth/codex.js";
import { resolveCodexHome } from "../config/paths.js";
import { getProviderProfile } from "../providers/registry.js";
import { preferredModel } from "../providers/default-model.js";
import { listSkillClients, type SkillClient } from "../skills/clients.js";
import { installSelectedClients } from "./client-selection.js";
import {
  assertUsableDefault,
  codexAlreadyEnabled,
  codexConsentIntro,
  codexStatusText,
  CODEX_CONSENT_PROMPT,
  configuredModel,
  keysToAsk,
  keyPrompt,
  normalizeProviders,
  persistProviderPlan,
  readCodexLogin,
  redactSecrets,
  renderProviderResult,
  usableProviderIds,
  type InitProviderId,
} from "./provider-selection.js";

export const MARKER_NAME = ".initialized";
export const MARKER_TEXT = "onboarding offered — re-run `lohra init` any time.\n";

const NO_PROVIDER_CONFIGURED = `no provider configured — there are three ways in:

  1. API key (paid, any provider)
       export ANTHROPIC_API_KEY=sk-...      # or OPENAI_API_KEY, OPENROUTER_API_KEY,
                                            # DEEPSEEK_API_KEY, GROQ_API_KEY,
                                            # TOGETHER_API_KEY, GEMINI_API_KEY
     Keys are also read from ~/.lohra/.env (one KEY=value per line), which is
     what the desktop app writes and what a Finder-launched app relies on.

  2. OpenAI/Codex subscription (no API key; opt-in, ToS-gray)
       lohra auth enable        # prints the ToS warning and asks for a yes
       lohra auth login         # Lohra's own login (auto-refreshing)

  3. Local models, keyless (nothing leaves the machine)
       ollama serve             # then, in another shell:
       lohra chat "oi" --provider ollama

Or name a provider explicitly with --provider <name>.

Not sure which? Run \`lohra init\` — it detects what this machine already has and
sets up the rest (it is read-only without a terminal, so it is safe in CI), or
\`lohra doctor\` for a read-only report with the exact command for each gap.`;

export interface OnboardingHarness {
  readonly name: string;
  readonly home: string;
  readonly installed: boolean;
  readonly homePresent: boolean;
}

export interface OnboardingSnapshot {
  readonly activeProfile: string | null;
  readonly authPreference: string;
  readonly authRoute: "api_key" | "subscription" | "unusable";
  readonly detectedProvider: string | null;
  readonly envFile: string;
  readonly envFilePresent: boolean;
  readonly harnesses: readonly OnboardingHarness[];
  readonly home: string;
  readonly interactive: boolean;
  readonly ollama: {
    readonly alive: boolean;
    readonly models: readonly string[];
    readonly url: string;
  };
  readonly providerError: string | null;
  readonly providerOrigin: string;
  readonly providerNames: readonly string[];
  readonly presentProviderVars: readonly string[];
  readonly subscriptionActive: boolean;
}

export class Prompter {
  constructor(
    private readonly reader: () => string | Promise<string>,
    private readonly writer: (text: string) => void,
  ) {}

  private async read(): Promise<string> {
    return ((await this.reader()) || "").trim();
  }

  async ask(label: string, defaultValue = ""): Promise<string> {
    try {
      this.writer(`${label} [${defaultValue || "skip"}]: `);
    } catch {
      // A broken prompt stream does not make onboarding fatal.
    }
    return (await this.read()) || defaultValue;
  }

  async confirm(label: string, defaultValue: boolean): Promise<boolean> {
    try {
      this.writer(`${label} [${defaultValue ? "Y/n" : "y/N"}]: `);
    } catch {
      // A broken prompt stream does not make onboarding fatal.
    }
    const answer = (await this.read()).toLowerCase();
    if (answer === "y" || answer === "yes") return true;
    if (answer === "n" || answer === "no") return false;
    return defaultValue;
  }

  note(text: string): void {
    try {
      this.writer(`${text}\n`);
    } catch {
      // A broken prompt stream does not make onboarding fatal.
    }
  }
}

export function markerPath(home: string): string {
  return join(home, MARKER_NAME);
}

export function markerPresent(home: string): boolean {
  try {
    return existsSync(markerPath(home));
  } catch {
    return false;
  }
}

export function writeMarker(home: string): string {
  const path = markerPath(home);
  try {
    mkdirSync(home, { recursive: true });
    writeFileSync(path, MARKER_TEXT, { encoding: "utf8", mode: 0o666 });
  } catch {
    // The oracle deliberately treats marker persistence as non-fatal.
  }
  return path;
}

export function shouldOfferWizard(options: {
  readonly snapshot: OnboardingSnapshot;
  readonly environment: Readonly<Record<string, string>>;
  readonly providerArgument?: string;
  readonly jsonOutput?: boolean;
  readonly noInput?: boolean;
  readonly isStdinTty: boolean;
  readonly isStderrTty: boolean;
}): boolean {
  if (options.jsonOutput || options.noInput) return false;
  if ((options.environment.LOHRA_NO_WIZARD ?? "").trim()) return false;
  if (!options.isStdinTty || !options.isStderrTty) return false;
  if (markerPresent(options.snapshot.home)) return false;
  if (options.providerArgument && getProviderProfile(options.providerArgument) === null)
    return false;
  if (options.providerArgument && getProviderProfile(options.providerArgument) !== null)
    return false;
  return !(
    options.snapshot.detectedProvider ||
    options.snapshot.authRoute === "subscription" ||
    (options.snapshot.ollama.alive && options.snapshot.ollama.models.length > 0)
  );
}

function row(label: string, value: string): string {
  return `  ${label.padEnd(13)}${value}`;
}

export function renderOnboardingReport(snapshot: OnboardingSnapshot): string {
  const provider = snapshot.providerError
    ? `error: ${snapshot.providerError}`
    : snapshot.detectedProvider
      ? `${snapshot.detectedProvider}  (from ${snapshot.providerOrigin})`
      : snapshot.presentProviderVars.length > 0
        ? `none detected (keys seen: ${snapshot.presentProviderVars.join(", ")})`
        : "none detected";
  const subscription = !snapshot.subscriptionActive
    ? "off"
    : snapshot.authRoute === "subscription"
      ? "active (OpenAI/Codex)"
      : `active, but preference=${snapshot.authPreference} — API keys are used`;
  const ollama = snapshot.ollama.alive
    ? `running — ${String(snapshot.ollama.models.length)} model(s): ${snapshot.ollama.models.join(", ") || "none pulled"}`
    : `not running (${snapshot.ollama.url})`;
  const harnesses = snapshot.harnesses
    .filter((harness) => harness.installed || harness.homePresent)
    .map((harness) => harness.name)
    .join(", ");
  return `${[
    "Lohra — environment",
    row("home", `${snapshot.home}  (profile: ${snapshot.activeProfile ?? "none"})`),
    row(".env", `${snapshot.envFile}  (${snapshot.envFilePresent ? "found" : "not found"})`),
    row("provider", provider),
    row("subscription", subscription),
    row("ollama", ollama),
    row("harnesses", harnesses || "none found"),
  ].join("\n")}\n\n`;
}

export function evaluateOnboarding(
  snapshot: OnboardingSnapshot,
  environment: Readonly<Record<string, string>>,
  codexHome = resolveCodexHome(environment),
): readonly [ready: boolean, message: string] {
  if (snapshot.authRoute === "unusable") {
    return [
      false,
      `not ready — preference=${snapshot.authPreference} but subscription mode is not usable.\n` +
        "  lohra auth login   # or take the key path: lohra auth prefer auto",
    ];
  }
  if (snapshot.authRoute === "subscription") {
    const login = readCodexLogin(snapshot.home, codexHome);
    if (!login.usable) return [false, codexStatusText({ enabled: true, login })];
    const remedy = codexModelRemedy(codexHome, environment);
    return remedy === null
      ? [true, "ready — OpenAI/Codex subscription (opt-in)."]
      : [false, `not ready — ${remedy}`];
  }
  const provider = (environment.LOHRA_PROVIDER ?? "").trim() || snapshot.detectedProvider || "";
  if (!provider) {
    if (snapshot.ollama.alive && snapshot.ollama.models.length > 0) {
      const model =
        preferredModel({ name: "ollama" }, environment) ?? snapshot.ollama.models[0] ?? "";
      return [true, `ready — provider ollama (local, keyless), model ${model}.`];
    }
    return [false, NO_PROVIDER_CONFIGURED];
  }
  const profile = getProviderProfile(provider);
  if (profile === null)
    return [false, `provider '${provider}' is selected but unknown — re-run \`lohra init\`.`];
  if (profile.requiresApiKey && !profile.envVars.some((name) => environment[name])) {
    const variable = profile.envVars[0] ?? "";
    return [
      false,
      `provider ${provider} is selected, but ${variable} is not set.\n` +
        `  export ${variable}=...   (or add it to ${snapshot.envFile}, or re-run \`lohra init\`)`,
    ];
  }
  if (provider === "ollama" && !snapshot.ollama.alive) {
    return [
      false,
      `provider ollama is selected, but no daemon answered at ${snapshot.ollama.url}.\n` +
        '  start it with:  ollama serve       then:  lohra chat "oi"',
    ];
  }
  const model = configuredModel(profile.name, environment);
  return [true, `ready — provider ${provider}${model ? `, model ${model}` : ""}.`];
}

export async function runConfigure(options: {
  readonly snapshot: OnboardingSnapshot;
  readonly prompter: Prompter;
  readonly base: string;
  readonly home: string;
  readonly codexHome: string;
  readonly environment: Record<string, string>;
  readonly writeOut: (text: string) => void;
  readonly chooseProviders: () => Promise<readonly InitProviderId[]>;
  readonly chooseDefault: (usable: readonly InitProviderId[]) => Promise<InitProviderId>;
  readonly chooseClients: (clients: readonly SkillClient[]) => Promise<readonly SkillClient[]>;
}): Promise<number> {
  const selected = normalizeProviders(await options.chooseProviders());
  const keys: Record<string, string> = {};
  for (const variable of keysToAsk(selected, options.environment)) {
    const value = (await options.prompter.ask(keyPrompt(variable))).trim();
    if (value) keys[variable] = value;
  }
  const alreadyEnabled = codexAlreadyEnabled(options.home);
  let codexConsent = false;
  const login = readCodexLogin(options.home, options.codexHome);
  if (selected.includes("codex")) {
    if (alreadyEnabled) options.prompter.note(codexConsentIntro(true));
    else {
      options.prompter.note(codexConsentIntro(false));
      codexConsent = await options.prompter.confirm(CODEX_CONSENT_PROMPT, false);
    }
    options.prompter.note(codexStatusText({ enabled: alreadyEnabled || codexConsent, login }));
  }
  const draft = { ...options.environment, ...keys };
  const usable = usableProviderIds({
    selected,
    anthropicKey: Boolean((draft.ANTHROPIC_API_KEY ?? "").trim()),
    openrouterKey: Boolean((draft.OPENROUTER_API_KEY ?? "").trim()),
    codexEnabled: alreadyEnabled || codexConsent,
    loginUsable: login.usable,
  });
  const defaultProvider =
    usable.length === 0 ? null : assertUsableDefault(await options.chooseDefault(usable), usable);
  const catalog = listSkillClients(options.environment);
  const picked = await options.chooseClients(catalog);
  for (const client of picked) {
    if (!catalog.some((item) => item.id === client.id)) {
      throw new Error(
        `unknown skill client '${client.id}' — choose Claude Code, Codex, OpenCode, or Pi`,
      );
    }
  }
  const pickedIds = new Set(picked.map((client) => client.id));
  const clients = catalog.filter((client) => pickedIds.has(client.id));
  let persisted: ReturnType<typeof persistProviderPlan>;
  try {
    persisted = persistProviderPlan({
      base: options.base,
      home: options.home,
      environment: options.environment,
      plan: { selected, keys, codexConsent, defaultProvider },
      subscriptionAlreadyActive: alreadyEnabled,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options.prompter.note(
      `failed to save init configuration: ${redactSecrets(message, Object.values(keys))}`,
    );
    return 2;
  }
  const failures = installSelectedClients(clients, (line) => {
    options.prompter.note(line);
  });
  const model =
    defaultProvider === "anthropic" || defaultProvider === "openrouter"
      ? configuredModel(defaultProvider, options.environment)
      : "";
  options.writeOut(
    `${renderProviderResult({
      selected,
      defaultProvider,
      persisted,
      keysPresent: {
        anthropic: Boolean((options.environment.ANTHROPIC_API_KEY ?? "").trim()),
        openrouter: Boolean((options.environment.OPENROUTER_API_KEY ?? "").trim()),
      },
      login: readCodexLogin(options.home, options.codexHome),
      codexEnabled: codexAlreadyEnabled(options.home),
      codexModelRemedy:
        defaultProvider === "codex"
          ? codexModelRemedy(options.codexHome, options.environment)
          : null,
      model,
      installFailures: failures,
    })}\n`,
  );
  return failures > 0 ? 2 : 0;
}

export async function runInit(options: {
  readonly snapshot: OnboardingSnapshot;
  readonly base: string;
  readonly home: string;
  readonly codexHome: string;
  readonly environment: Record<string, string>;
  readonly noInput: boolean;
  readonly isTty: boolean;
  readonly prompter: Prompter;
  readonly writeOut: (text: string) => void;
  readonly chooseProviders: () => Promise<readonly InitProviderId[]>;
  readonly chooseDefault: (usable: readonly InitProviderId[]) => Promise<InitProviderId>;
  readonly chooseClients: (clients: readonly SkillClient[]) => Promise<readonly SkillClient[]>;
}): Promise<number> {
  options.writeOut(renderOnboardingReport(options.snapshot));
  if (options.noInput || !options.snapshot.interactive || !options.isTty) {
    options.writeOut(
      `${evaluateOnboarding(options.snapshot, options.environment, options.codexHome)[1]}\n`,
    );
    return 0;
  }
  const failures = await runConfigure(options);
  if (failures > 0) return 2;
  const path = writeMarker(options.home);
  if (!markerPresent(options.home)) {
    options.prompter.note(`failed to write the init marker at ${path}`);
    return 2;
  }
  return 0;
}
