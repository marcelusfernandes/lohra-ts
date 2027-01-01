#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { failureReportLines } from "./cli/failure-messages.js";
import { promptSelect } from "./cli/terminal-select.js";
import { TerminalInputError, terminalInput } from "./cli/terminal-io.js";

import { VERSION } from "./version.js";
import { resolveCodexHome, resolvePaths } from "./config/paths.js";
import { applyEnvFile } from "./config/env-file.js";
import { runModels } from "./commands/models.js";
import { runLearn } from "./commands/learn.js";
import { runTiers } from "./commands/tiers.js";
import { runAuth } from "./commands/auth.js";
import { runChat } from "./commands/chat.js";
import { runCron } from "./commands/cron.js";
import { runServe } from "./commands/serve.js";
import { runWorkflowCommand } from "./commands/workflow.js";
import { runDashboard } from "./commands/dashboard.js";
import { runUpdate } from "./commands/update.js";
import { runSkills } from "./commands/skills.js";
import { resolveCodexDefaultModel } from "./auth/codex.js";
import { subscriptionActive } from "./auth/credentials.js";
import type { OAuthPost } from "./auth/oauth.js";
import { runDoctor, runPendingEffects } from "./doctor/index.js";
import type { OllamaStatus } from "./doctor/model.js";
import { buildEnvironment, probeOllamaDown } from "./doctor/snapshot.js";
import { stringifyJsonPreservingNumbers } from "./serialization/json-numbers.js";
import { runProfile } from "./onboarding/profiles.js";
import {
  CLIENT_SELECTION_HINT,
  CLIENT_SELECTION_TITLE,
  clientsFromLine,
} from "./onboarding/client-selection.js";
import { promptInitDefault, promptInitProviders } from "./onboarding/provider-selection.js";
import {
  Prompter,
  runInit,
  type OnboardingHarness,
  type OnboardingSnapshot,
} from "./onboarding/wizard.js";
import { readExportable, writeExportable } from "./skills/export.js";
import {
  AUTH_SPEC,
  CHAT_SPEC,
  COMMAND_SUMMARY,
  CRON_SPEC,
  DASHBOARD_SPEC,
  DOCTOR_SPEC,
  doctorArgs,
  isPendingEffectsFlag,
  INIT_SPEC,
  LEARN_SPEC,
  MODELS_SPEC,
  PROFILE_SPEC,
  SERVE_SPEC,
  SKILL_EXPORT_SPEC,
  SKILL_SPEC,
  SUBCOMMAND_HELP,
  TIERS_LIST_SPEC,
  TIERS_SPEC,
  TIERS_SUGGEST_SPEC,
  UPDATE_SPEC,
  WORKFLOW_AUDIT_SPEC,
  WORKFLOW_LIST_SPEC,
  WORKFLOW_NOTICES_SPEC,
  WORKFLOW_TEMPLATES_SPEC,
  WORKFLOW_SPEC,
  WORKFLOW_WATCH_SPEC,
  type CommandSpec,
} from "./cli/arg-spec.js";
import {
  classifyUnknownCommand,
  invalidTopLevelChoice,
  LEVELS,
  parseCommand,
  renderError,
  renderHelp,
  TOP_LEVEL,
  unexpectedArguments,
  type Level,
  type ParseResult,
} from "./cli/arg-validation.js";

// Issue #402: `workflow notices` has no entry in `arg-validation.ts`'s
// `LEVELS` (outside this issue's Files) — same `Level` shape, declared
// locally instead of growing that file's own record.
const WORKFLOW_NOTICES_LEVEL: Level = { banner: "usage: lohra workflow notices [options]\n" };

const version = VERSION;
const commands = [
  "init",
  "doctor",
  "chat",
  "dashboard",
  "serve",
  "cron",
  "workflow",
  "models",
  "tiers",
  "profile",
  "auth",
  "skill",
  "update",
  "skills",
  "learn",
] as const;

const SPEC_BY_COMMAND: Readonly<
  Record<string, { readonly spec: CommandSpec; readonly level: Level }>
> = {
  init: { spec: INIT_SPEC, level: LEVELS.init },
  learn: { spec: LEARN_SPEC, level: LEVELS.learn },
  doctor: { spec: DOCTOR_SPEC, level: LEVELS.doctor },
  chat: { spec: CHAT_SPEC, level: LEVELS.chat },
  dashboard: { spec: DASHBOARD_SPEC, level: LEVELS.dashboard },
  cron: { spec: CRON_SPEC, level: LEVELS.cron },
  serve: { spec: SERVE_SPEC, level: LEVELS.serve },
  models: { spec: MODELS_SPEC, level: LEVELS.models },
  auth: { spec: AUTH_SPEC, level: LEVELS.auth },
  profile: { spec: PROFILE_SPEC, level: LEVELS.profile },
  update: { spec: UPDATE_SPEC, level: LEVELS.update },
};

interface HelpEntry {
  readonly spec: CommandSpec;
  readonly level: Level;
  readonly summary: string;
  readonly subcommands?: Readonly<Record<string, string>>;
}

// One entry per top-level command, read by `lohra <command> --help`. Unlike
// `SPEC_BY_COMMAND`, this also covers `workflow`, `tiers`, and `skill` —
// dispatcher commands whose own spec never reaches `resolveParse`'s generic
// branch but still needs a `--help` rendering of its own.
const HELP_BY_COMMAND: Readonly<Record<string, HelpEntry>> = {
  learn: {
    spec: LEARN_SPEC,
    level: LEVELS.learn,
    summary: COMMAND_SUMMARY.learn as string,
    subcommands: SUBCOMMAND_HELP.learn,
  },
  init: { spec: INIT_SPEC, level: LEVELS.init, summary: COMMAND_SUMMARY.init as string },
  doctor: { spec: DOCTOR_SPEC, level: LEVELS.doctor, summary: COMMAND_SUMMARY.doctor as string },
  chat: { spec: CHAT_SPEC, level: LEVELS.chat, summary: COMMAND_SUMMARY.chat as string },
  dashboard: {
    spec: DASHBOARD_SPEC,
    level: LEVELS.dashboard,
    summary: COMMAND_SUMMARY.dashboard as string,
  },
  serve: { spec: SERVE_SPEC, level: LEVELS.serve, summary: COMMAND_SUMMARY.serve as string },
  cron: {
    spec: CRON_SPEC,
    level: LEVELS.cron,
    summary: COMMAND_SUMMARY.cron as string,
    subcommands: SUBCOMMAND_HELP.cron,
  },
  workflow: {
    spec: WORKFLOW_SPEC,
    level: LEVELS.workflow,
    summary: COMMAND_SUMMARY.workflow as string,
    subcommands: SUBCOMMAND_HELP.workflow,
  },
  models: { spec: MODELS_SPEC, level: LEVELS.models, summary: COMMAND_SUMMARY.models as string },
  tiers: {
    spec: TIERS_SPEC,
    level: LEVELS.tiers,
    summary: COMMAND_SUMMARY.tiers as string,
    subcommands: SUBCOMMAND_HELP.tiers,
  },
  profile: {
    spec: PROFILE_SPEC,
    level: LEVELS.profile,
    summary: COMMAND_SUMMARY.profile as string,
    subcommands: SUBCOMMAND_HELP.profile,
  },
  auth: {
    spec: AUTH_SPEC,
    level: LEVELS.auth,
    summary: COMMAND_SUMMARY.auth as string,
    subcommands: SUBCOMMAND_HELP.auth,
  },
  skill: {
    spec: SKILL_SPEC,
    level: LEVELS.skill,
    summary: COMMAND_SUMMARY.skill as string,
    subcommands: SUBCOMMAND_HELP.skill,
  },
  update: { spec: UPDATE_SPEC, level: LEVELS.update, summary: COMMAND_SUMMARY.update as string },
};

export interface CliIo {
  readonly environment: Record<string, string>;
  readonly stdout: (value: string) => void;
  readonly stderr: (value: string) => void;
  readonly probeOllama?: () => Promise<boolean | OllamaStatus>;
  readonly isTty?: boolean;
  readonly readLine?: () => string | Promise<string>;
  readonly oauthPost?: OAuthPost;
  /** Diretório do contexto e das ferramentas de arquivo. Padrão process.cwd(). */
  readonly cwd?: string;
}

function defaultIo(): CliIo {
  return {
    environment: Object.fromEntries(
      Object.entries(process.env).flatMap(([key, value]) =>
        value === undefined ? [] : [[key, value]],
      ),
    ),
    stdout: (value) => process.stdout.write(value),
    stderr: (value) => process.stderr.write(value),
    isTty: process.stdin.isTTY && process.stderr.isTTY,
  };
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function help(): string {
  const lines = [
    TOP_LEVEL.banner.trimEnd(),
    "",
    "Lohra AI agent.",
    "",
    "commands:",
    ...commands.map((name) => `  ${name.padEnd(12)}${COMMAND_SUMMARY[name] as string}`),
    "",
    "options:",
    "  --version           show the installed version",
  ];
  return `${lines.join("\n")}\n`;
}

/** Parses `rest` against `command`'s spec (or, for `tiers`/`skill`, first
 * resolves the required sub-action and then the matching nested spec),
 * reports any error with that level's own usage banner, and returns the
 * successful `ParseResult` otherwise. Returns `null` after already writing
 * the rejection to `io.stderr` and the caller should return exit code 2
 * immediately. */
function resolveParse(io: CliIo, command: string, rest: readonly string[]): ParseResult | null {
  if (command === "workflow") {
    const action = rest[0];
    // `actions` itself stays byte-identical to keep
    // `scripts/mutations/workflow-audit-live-mutants.ts`'s
    // `M9-workflow-run-accepted` anchor intact (issue #402's Files never
    // include `scripts/`); `knownActions` is the actual (wider) check.
    const actions = ["list", "watch", "audit"] as const;
    const knownActions: readonly string[] = [...actions, "notices", "templates"];
    if (!knownActions.includes(action ?? "")) {
      const outer = parseCommand(WORKFLOW_SPEC, rest);
      io.stderr(
        renderError(
          outer.error ?? { kind: "requiredMissing", name: "workflow_cmd" },
          LEVELS.workflow,
        ),
      );
      return null;
    }
    const childSpec =
      action === "list"
        ? WORKFLOW_LIST_SPEC
        : action === "watch"
          ? WORKFLOW_WATCH_SPEC
          : action === "notices"
            ? WORKFLOW_NOTICES_SPEC
            : action === "templates"
              ? WORKFLOW_TEMPLATES_SPEC
              : WORKFLOW_AUDIT_SPEC;
    // Issue #402: `workflow notices` isn't in `arg-validation.ts`'s `LEVELS`
    // (outside this issue's Files) — a plain `Level` literal here, same
    // shape (`{banner}`), is enough for `renderError`/`renderHelp`.
    const level =
      action === "list"
        ? LEVELS.workflowList
        : action === "watch"
          ? LEVELS.workflowWatch
          : action === "notices"
            ? WORKFLOW_NOTICES_LEVEL
            : action === "templates"
              ? LEVELS.workflowTemplates
              : LEVELS.workflowAudit;
    const inner = parseCommand(childSpec, rest.slice(1));
    if (inner.error !== null) {
      io.stderr(renderError(inner.error, level));
      return null;
    }
    if (inner.extras.length > 0) {
      io.stderr(unexpectedArguments(inner.extras));
      return null;
    }
    return inner;
  }
  if (command === "tiers" || command === "skill") {
    const isSkill = command === "skill";
    const validActions = isSkill ? (["export"] as const) : (["list", "suggest"] as const);
    const action = rest[0];
    if (!(validActions as readonly string[]).includes(action ?? "")) {
      const outer = parseCommand(isSkill ? SKILL_SPEC : TIERS_SPEC, rest);
      const destName = isSkill ? "skill_cmd" : "tiers_cmd";
      io.stderr(
        renderError(
          outer.error ?? { kind: "requiredMissing", name: destName },
          isSkill ? LEVELS.skill : LEVELS.tiers,
        ),
      );
      return null;
    }
    const childSpec = isSkill
      ? SKILL_EXPORT_SPEC
      : action === "list"
        ? TIERS_LIST_SPEC
        : TIERS_SUGGEST_SPEC;
    const level = isSkill
      ? LEVELS.skillExport
      : action === "list"
        ? LEVELS.tiersList
        : LEVELS.tiersSuggest;
    const inner = parseCommand(childSpec, rest.slice(1));
    if (inner.error !== null) {
      io.stderr(renderError(inner.error, level));
      return null;
    }
    if (inner.extras.length > 0) {
      io.stderr(unexpectedArguments(inner.extras));
      return null;
    }
    return inner;
  }
  const entry = SPEC_BY_COMMAND[command] as { readonly spec: CommandSpec; readonly level: Level };
  const parsed = parseCommand(entry.spec, rest);
  if (parsed.error !== null) {
    io.stderr(renderError(parsed.error, entry.level));
    return null;
  }
  if (parsed.extras.length > 0) {
    io.stderr(unexpectedArguments(parsed.extras));
    return null;
  }
  return parsed;
}

/** A failure that reaches the entry point is reported, not rethrown: the user
 * reads `error: <message>` plus one `caused by:` line per level (the guidance
 * of a refusal lives in the causes), never a Node stack trace. Nothing is
 * dropped, and the exit code is non-zero. */
function reportFailure(error: unknown, io: CliIo, json: boolean): number {
  const report = failureReportLines(error).join("\n");
  if (json) io.stdout(`${stringifyJsonPreservingNumbers({ error: report })}\n`);
  io.stderr(`error: ${report}\n`);
  return 1;
}

/** How long a command that failed gets to end by itself, once its report is
 * out, before the process is ended with the reported code. */
const FAILURE_EXIT_GRACE_MS = 500;

export interface FlushableStream {
  readonly destroyed: boolean;
  readonly writable: boolean;
  write(chunk: string, callback: () => void): unknown;
}

export interface FailureExit {
  readonly streams: readonly FlushableStream[];
  readonly exit: (code: number) => void;
  readonly graceMs: number;
}

/** Resolves once everything already written to `stream` has left the process.
 * On Windows a TTY write is asynchronous, so a `process.exit` straight after
 * the report could cut it; an empty write is queued behind the report and its
 * callback runs when the report is out. */
function flushed(stream: FlushableStream): Promise<void> {
  return new Promise((done) => {
    if (stream.destroyed || !stream.writable) done();
    else
      stream.write("", () => {
        done();
      });
  });
}

/** A command that failed can leave a handle open (a server that did not close,
 * a timer), and the event loop would then keep the process alive after the
 * report. This ends it with `code`, but only after `graceMs` (a process that
 * can end by itself does, and the timer is `unref`ed so it never holds one)
 * and only after stdout and stderr have flushed, so the report is never cut.
 * Called for a reported failure only; a success is left to end on its own. */
export function endAfterFailure(code: number, override: Partial<FailureExit> = {}): NodeJS.Timeout {
  const {
    streams = [process.stdout, process.stderr],
    exit = (value: number) => process.exit(value),
    graceMs = FAILURE_EXIT_GRACE_MS,
  } = override;
  const timer = setTimeout(() => {
    void Promise.all(streams.map(flushed)).then(() => {
      exit(code);
    });
  }, graceMs);
  timer.unref();
  return timer;
}

export interface CliOutcome {
  readonly code: number;
  /** The command failed: it threw and `runCli` reported it, or it returned a
   * result that flagged an incomplete shutdown (a handle may still be open). */
  readonly failed: boolean;
}

/** `runCli` plus whether the command failed, which the process entry point
 * needs to decide on ending the process after the report. */
export async function runCliOutcome(
  argv: readonly string[],
  supplied?: CliIo,
): Promise<CliOutcome> {
  // Set by the single parse that accepted the arguments, so the failure report
  // honours exactly the `--json` the parser saw (`--js` yes, `-- --json` no).
  let json = false;
  let failed = false;
  try {
    const code = await runCommand(
      argv,
      supplied,
      (requested) => {
        json = requested;
      },
      () => {
        failed = true;
      },
    );
    return { code, failed };
  } catch (error) {
    return { code: reportFailure(error, supplied ?? defaultIo(), json), failed: true };
  }
}

export async function runCli(argv: readonly string[], supplied?: CliIo): Promise<number> {
  return (await runCliOutcome(argv, supplied)).code;
}

async function runCommand(
  argv: readonly string[],
  supplied: CliIo | undefined,
  announceJson: (json: boolean) => void,
  announceFailure: () => void,
): Promise<number> {
  const io = supplied ?? defaultIo();
  if (argv[0] === "--version") {
    io.stdout(`lohra ${version}\n`);
    return 0;
  }
  if (argv.length === 0) {
    io.stdout(`lohra ${version} — see \`lohra --help\`\n`);
    return 0;
  }
  if (argv[0] === "--help" || argv[0] === "-h") {
    io.stdout(help());
    return 0;
  }
  const command = argv[0] as string;
  // Global skill management is independent of Lohra profiles, auth and providers.
  if (command === "skills") return runSkills(argv.slice(1), io);
  if (
    command !== "doctor" &&
    command !== "models" &&
    command !== "tiers" &&
    command !== "auth" &&
    command !== "chat" &&
    command !== "serve" &&
    command !== "dashboard" &&
    command !== "init" &&
    command !== "profile" &&
    command !== "learn" &&
    command !== "skill" &&
    command !== "workflow" &&
    command !== "cron" &&
    command !== "update"
  ) {
    if ((commands as readonly string[]).includes(command)) {
      io.stderr(`lohra: ${command} is not implemented in the TypeScript bootstrap\n`);
    } else {
      // classifyUnknownCommand scans for the first non-option-like token to
      // test against the known command names. Measured: `lohra --frobnicate`
      // (solo) -> unexpected argument; `lohra --profile foo` -> unknown
      // command "foo" (NOT "unexpected --profile"); `lohra --frobnicate
      // extra1 extra2` -> unknown command "extra1".
      const classification = classifyUnknownCommand(argv);
      io.stderr(
        classification.kind === "invalidChoice"
          ? invalidTopLevelChoice(classification.value, commands)
          : unexpectedArguments(classification.tokens),
      );
    }
    return 2;
  }

  if (command === "tiers" && argv[1] === "suggest" && (argv[2] === "--help" || argv[2] === "-h")) {
    io.stdout(renderHelp(LEVELS.tiersSuggest, TIERS_SUGGEST_SPEC, SUBCOMMAND_HELP.tiers.suggest));
    return 0;
  }
  if (argv[1] === "--help" || argv[1] === "-h") {
    const entry = HELP_BY_COMMAND[command] as HelpEntry;
    io.stdout(renderHelp(entry.level, entry.spec, entry.summary, entry.subcommands));
    return 0;
  }

  const rest = command === "doctor" ? doctorArgs(argv.slice(1)) : argv.slice(1);
  if (command === "doctor" && rest.some(isPendingEffectsFlag)) return runPendingEffects(rest, io);
  const parsed = resolveParse(io, command, rest);
  if (parsed === null) return 2;

  const json = parsed.options.has("--json");
  announceJson(json);
  const profileValue = parsed.options.get("--profile") as string | undefined;
  const environment = { ...io.environment };
  if (profileValue !== undefined) environment.LOHRA_PROFILE = profileValue;
  let paths;
  try {
    paths = resolvePaths(environment);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json) io.stdout(`${stringifyJsonPreservingNumbers({ error: message })}\n`);
    io.stderr(`${message}\n`);
    return 2;
  }
  if (command === "learn") return runLearn(paths.home, parsed.positionals, json, io);
  applyEnvFile(paths.envFile, environment);
  const codexHome = resolveCodexHome(environment);
  const normalizeProbe = async (): Promise<OllamaStatus> => {
    const value = await (io.probeOllama ?? probeOllamaDown)();
    return typeof value === "boolean"
      ? {
          alive: value,
          detail: value ? "" : "ConnectError",
          models: [],
          url: "http://localhost:11434/api/tags",
        }
      : value;
  };
  if (command === "workflow") {
    const action = argv[1] as "list" | "watch" | "audit" | "notices" | "templates";
    const option = (name: string): unknown => parsed.options.get(name);
    return runWorkflowCommand({
      action,
      databasePath: join(paths.home, "state.db"),
      home: paths.home,
      stdout: io.stdout,
      stderr: io.stderr,
      args: {
        ...(parsed.positionals[0] === undefined ? {} : { run_id: parsed.positionals[0] }),
        ...(parsed.options.has("--last") ? { last: true } : {}),
        ...(parsed.options.has("--events") ? { events: true } : {}),
        ...(parsed.options.has("--all") ? { all: true } : {}),
        ...(parsed.options.has("--json") ? { json: true } : {}),
        ...(option("--poll") === undefined ? {} : { poll: option("--poll") }),
        ...(option("--limit") === undefined ? {} : { limit: option("--limit") }),
        ...(option("--node") === undefined ? {} : { node_id: option("--node") }),
        ...(option("--event") === undefined ? {} : { event_type: option("--event") }),
        ...(option("--sub-id") === undefined ? {} : { sub_id: option("--sub-id") }),
        ...(option("--segment-id") === undefined ? {} : { segment_id: option("--segment-id") }),
        ...(option("--attempt") === undefined ? {} : { attempt: option("--attempt") }),
        ...(option("--after-seq") === undefined ? {} : { after_seq: option("--after-seq") }),
        ...(option("--snapshot-seq") === undefined
          ? {}
          : { snapshot_seq: option("--snapshot-seq") }),
        ...(option("--ack") === undefined ? {} : { ack: option("--ack") }),
      },
    });
  }
  if (command === "profile") {
    const result = runProfile(parsed.positionals[0] as string, parsed.positionals[1], {
      base: paths.base,
      activeProfile: paths.profile,
    });
    io.stdout(result.stdout);
    io.stderr(result.stderr);
    return result.code;
  }
  if (command === "skill") {
    const name = parsed.positionals[0] as string;
    const destination = parsed.options.get("--to") as string | undefined;
    try {
      if (destination !== undefined) {
        io.stdout(`wrote ${writeExportable(name, destination)}\n`);
      } else {
        io.stdout(readExportable(name));
      }
      return 0;
    } catch (error) {
      io.stderr(`error: ${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
  }
  if (command === "init") {
    const ollama = await normalizeProbe();
    const doctor = buildEnvironment(environment, paths, ollama);
    const harnesses: OnboardingHarness[] = doctor.harnesses.map((value) => ({
      name: stringField(value.name),
      home: stringField(value.home),
      installed: value.installed === true,
      homePresent: value.home_present === true,
    }));
    const onboarding: OnboardingSnapshot = {
      activeProfile: doctor.active_profile,
      authPreference: doctor.auth_preference,
      authRoute: doctor.auth_route,
      detectedProvider: doctor.detected_provider,
      envFile: doctor.env_file,
      envFilePresent: doctor.env_file_present,
      harnesses,
      home: doctor.home,
      interactive: io.isTty ?? doctor.interactive,
      ollama: doctor.ollama,
      providerError: doctor.provider_error,
      providerOrigin: doctor.provider_origin,
      providerNames: doctor.providers.map((provider) => provider.provider),
      presentProviderVars: doctor.providers.flatMap((provider) => provider.present_vars),
      subscriptionActive: doctor.subscription_active,
    };
    const terminal = supplied === undefined ? terminalInput() : undefined;
    try {
      if (!parsed.options.has("--no-input")) terminal?.start();
      return await runInit({
        snapshot: onboarding,
        base: paths.base,
        home: paths.home,
        environment,
        noInput: parsed.options.has("--no-input"),
        isTty: io.isTty ?? terminal?.isTty ?? false,
        codexHome,
        prompter: new Prompter(io.readLine ?? terminal?.readLine ?? (() => ""), io.stderr),
        writeOut: io.stdout,
        chooseProviders: () =>
          promptInitProviders({
            ...(terminal === undefined ? {} : { terminal }),
            readLine: io.readLine ?? (() => ""),
            write: io.stderr,
          }),
        chooseDefault: (usable) =>
          promptInitDefault({
            ...(terminal === undefined ? {} : { terminal }),
            readLine: io.readLine ?? (() => ""),
            write: io.stderr,
            usable,
          }),
        chooseClients: async (clients) => {
          if (terminal) {
            return promptSelect({
              input: terminal,
              write: io.stderr,
              title: CLIENT_SELECTION_TITLE,
              hint: CLIENT_SELECTION_HINT,
              mode: "multiple",
              items: clients.map((client) => ({
                id: client.id,
                label: `${client.name}  ${client.skillsDirectory}`,
                value: client,
              })),
            });
          }
          return clientsFromLine(await (io.readLine ?? (() => ""))(), clients);
        },
      });
    } catch (error) {
      if (!(error instanceof TerminalInputError)) throw error;
      io.stderr(`${error.message}\n`);
      io.stderr("init interrupted; configuration was not completed. Re-run lohra init.\n");
      return 2;
    } finally {
      terminal?.close();
    }
  }
  if (command === "auth") {
    const action = parsed.positionals[0] as string;
    const rawValue = parsed.positionals[1];
    const result = await runAuth({
      action,
      ...(rawValue === undefined ? {} : { value: rawValue }),
      assumeYes: parsed.options.has("--yes"),
      noInput: parsed.options.has("--no-input"),
      home: paths.home,
      codexHome,
      isTty: io.isTty ?? false,
      ...(io.oauthPost === undefined ? {} : { post: io.oauthPost }),
    });
    io.stdout(result.stdout);
    io.stderr(result.stderr);
    return result.code;
  }
  if (command === "serve") {
    if (subscriptionActive(paths.home)) {
      io.stderr(
        "refusing to serve: subscription mode is active, and relaying your ChatGPT/Codex subscription through this server would expose it. Run `lohra auth disable` (or use an API key) to serve — this gate is unconditional, so `lohra auth prefer api_key` does NOT lift it.\n",
      );
      return 2;
    }
    const host = parsed.options.get("--host") as string | undefined;
    const port = parsed.options.get("--port") as string | undefined;
    const tools = parsed.options.get("--tools") as string | undefined;
    return await runServe({
      configuration: {
        host: host ?? "127.0.0.1",
        port: Number.parseInt(port ?? "8000", 10),
        insecure: parsed.options.has("--insecure"),
        tools: tools ?? "",
      },
      environment,
      stdout: io.stdout,
      stderr: io.stderr,
    });
  }
  if (command === "dashboard") {
    return runDashboard({
      publicErrors: true,
      flags: parsed.options,
      environment,
      home: paths.home,
      codexHome,
      cwd: io.cwd ?? process.cwd(),
      stderr: io.stderr,
    });
  }
  if (command === "chat") {
    const result = await runChat({
      publicErrors: true,
      input: parsed.positionals[0] as string,
      flags: parsed.options,
      environment,
      // Só o exportador precisa da base anterior à aplicação do .env.
      langfuseEnvDir: resolve(paths.base),
      home: resolve(paths.home),
      codexHome,
      // Follow links before .. so context and file tools agree on the physical directory.
      cwd: io.cwd === undefined ? process.cwd() : realpathSync.native(io.cwd),
    });
    io.stdout(result.stdout);
    io.stderr(result.stderr);
    if (result.failed) announceFailure();
    return result.code;
  }
  if (command === "cron") {
    const result = runCron({ argv, home: paths.home });
    io.stdout(result.stdout);
    io.stderr(result.stderr);
    return result.code;
  }
  if (command === "update") {
    return runUpdate({
      check: parsed.options.has("--check"),
      reinstall: parsed.options.has("--reinstall"),
      yes: parsed.options.has("--yes"),
      stdout: io.stdout,
      stderr: io.stderr,
    });
  }
  if (command === "models") {
    const provider = parsed.options.get("--provider") as string | undefined;
    const subscriptionModel = resolveCodexDefaultModel(codexHome);
    const result = await runModels({
      json,
      home: paths.home,
      environment,
      probeOllama: normalizeProbe,
      subscriptionActive: subscriptionActive(paths.home),
      ...(subscriptionModel === null ? {} : { subscriptionModel }),
      ...(provider === undefined ? {} : { provider }),
    });
    io.stdout(result.stdout);
    io.stderr(result.stderr);
    return result.code;
  }
  if (command === "tiers") {
    // The child spec receives only the flags following the validated action.
    const result = await runTiers({
      action: argv[1] as string,
      noInput: parsed.options.has("--no-input"),
      yes: parsed.options.has("--yes"),
      ...(io.isTty ? { terminal: io } : {}),
      home: paths.home,
      profile: paths.profile,
      environment,
      probeOllama: normalizeProbe,
    });
    io.stdout(result.stdout);
    io.stderr(result.stderr);
    return result.code;
  }
  const result = await runDoctor({
    json,
    environment,
    ...(io.probeOllama === undefined ? {} : { probeOllama: io.probeOllama }),
  });
  io.stdout(result.output);
  return result.code;
}

if (
  process.argv[1] !== undefined &&
  realpathSync(resolve(process.argv[1])) === realpathSync(resolve(fileURLToPath(import.meta.url)))
) {
  const outcome = await runCliOutcome(process.argv.slice(2));
  process.exitCode = outcome.code;
  if (outcome.failed) endAfterFailure(outcome.code);
}
