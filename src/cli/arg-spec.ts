/** Declarative, per-command argument specs — each subcommand's own flags
 * and positionals, declared once. This is the single source
 * `arg-validation.ts`'s shared `parseCommand()` reads from, and the only
 * thing `chat.ts` reads its flags from — so extraction and validation can
 * never independently drift the way `chat.ts`'s standalone `takesValue` set
 * once did (it was missing `--max-parallel`, a real flag, and carried
 * `--temperature`, which `chat`'s spec has never declared).
 *
 * Only commands actually implemented in this TypeScript bootstrap have a
 * spec here — `dashboard`, `cron`, `workflow`, and `update` are refused
 * before dispatch (see cli.ts) and are out of scope.
 *
 * Flag declaration ORDER is significant: an ambiguous-prefix error (e.g.
 * `option --pro is ambiguous; could match --profile, --provider`) lists
 * candidates in this array's own declaration order — a deliberate design
 * choice, not a computed sort. Do not alphabetize. */

export interface FlagSpec {
  readonly name: string;
  readonly takesValue: boolean;
  readonly type?: "int" | "float" | "finiteFloat";
}

export interface PositionalSpec {
  readonly name: string;
  readonly required: boolean;
  readonly choices?: readonly string[];
}

export interface CommandSpec {
  readonly flags: readonly FlagSpec[];
  readonly positionals: readonly PositionalSpec[];
}

const COMMON_FLAGS: readonly FlagSpec[] = [
  { name: "--profile", takesValue: true },
  { name: "--no-input", takesValue: false },
];

function spec(
  flags: readonly FlagSpec[],
  positionals: readonly PositionalSpec[] = [],
): CommandSpec {
  return { flags, positionals };
}

export const INIT_SPEC = spec(COMMON_FLAGS);

export const LEARN_SPEC = spec(
  [...COMMON_FLAGS, { name: "--json", takesValue: false }],
  [
    { name: "action", required: true, choices: ["list", "retire"] },
    { name: "id", required: false },
  ],
);

const pendingEffectsFlag = "--pending-effects";

// Keep doctor's original unambiguous --p alias for --profile. Everything
// after -- is literal, even if it resembles the old alias.
export function doctorArgs(args: readonly string[]): readonly string[] {
  const end = args.indexOf("--");
  return args.map((arg, i) =>
    (end === -1 || i < end) && (arg === "--p" || arg.startsWith("--p="))
      ? "--profile" + arg.slice(3)
      : arg,
  );
}

// Route even malformed requests through private error reporting. An earlier
// option may stop parseCommand before it reaches this flag or its value.
export function isPendingEffectsFlag(arg: string): boolean {
  const name = arg.split("=", 1)[0] ?? "";
  return name.startsWith("--pe") && pendingEffectsFlag.startsWith(name);
}

export const DOCTOR_SPEC = spec([
  ...COMMON_FLAGS,
  { name: "--json", takesValue: false },
  { name: pendingEffectsFlag, takesValue: false },
]);

export const SUPERVISE_ACTIONS = ["status", "enable", "pause", "cancel", "revoke", "run"] as const;
export const SUPERVISE_SPEC = spec(
  [
    { name: "--profile", takesValue: true },
    { name: "--json", takesValue: false },
    { name: "--session", takesValue: true },
    { name: "--task", takesValue: true },
    { name: "--revision", takesValue: true },
    { name: "--verify", takesValue: true },
    { name: "--minutes", takesValue: true, type: "int" },
    { name: "--restarts", takesValue: true, type: "int" },
    { name: "--tokens", takesValue: true, type: "int" },
    { name: "--confirm-local-result", takesValue: false },
    { name: "--wait-ms", takesValue: true, type: "int" },
  ],
  [{ name: "action", required: true, choices: SUPERVISE_ACTIONS }],
);

export const CHAT_SPEC = spec(
  [
    ...COMMON_FLAGS,
    { name: "--model", takesValue: true },
    { name: "--provider", takesValue: true },
    { name: "--session", takesValue: true },
    { name: "--no-tools", takesValue: false },
    { name: "--yolo", takesValue: false },
    { name: "--json", takesValue: false },
    { name: "--max-parallel", takesValue: true, type: "int" },
    { name: "--max-iterations", takesValue: true, type: "int" },
    { name: "--ack-effects", takesValue: true },
    { name: "--verify", takesValue: true },
    { name: "--terminal-mac", takesValue: false },
    { name: "--terminal-mac-timeout", takesValue: true, type: "int" },
  ],
  [{ name: "prompt", required: true }],
);

export const DASHBOARD_SPEC = spec([
  ...COMMON_FLAGS,
  { name: "--model", takesValue: true },
  { name: "--provider", takesValue: true },
  { name: "--host", takesValue: true },
  { name: "--port", takesValue: true, type: "int" },
  { name: "--insecure", takesValue: false },
  { name: "--no-open", takesValue: false },
]);

export const WATCH_SPEC = spec([
  { name: "--profile", takesValue: true },
  { name: "--session", takesValue: true },
  { name: "--json", takesValue: false },
]);

export const CRON_SPEC = spec(
  [
    ...COMMON_FLAGS,
    { name: "--interval", takesValue: true, type: "int" },
    { name: "--cron", takesValue: true },
    { name: "--at", takesValue: true, type: "float" },
    { name: "--name", takesValue: true },
    { name: "--prompt", takesValue: true },
  ],
  [
    { name: "action", required: true, choices: ["list", "add", "remove", "pause", "resume"] },
    { name: "job_id", required: false },
  ],
);

// --port is a plain value flag here, not typed `int`: the oracle's own
// `serve --port <bad>` invalid-int rejection has not been measured, so
// emulating its message would risk a byte-format guess. Declared open.
export const SERVE_SPEC = spec([
  ...COMMON_FLAGS,
  { name: "--host", takesValue: true },
  { name: "--port", takesValue: true },
  { name: "--insecure", takesValue: false },
  { name: "--tools", takesValue: true },
]);

export const MODELS_SPEC = spec([
  ...COMMON_FLAGS,
  { name: "--provider", takesValue: true },
  { name: "--json", takesValue: false },
]);

// `tiers` itself takes no flags — only its `list`/`suggest` children do
// (each also accepting the common `--profile`/`--no-input` flags). The dest
// name `tiers_cmd` and the choice order below (`list` then `suggest`) are
// this command's own contract: both feed directly into the "missing
// required argument"/"invalid value" error text, so changing either
// changes user-facing output.
export const TIERS_SPEC = spec(
  [],
  [{ name: "tiers_cmd", required: true, choices: ["list", "suggest"] }],
);
export const TIERS_LIST_SPEC = spec(COMMON_FLAGS);
export const TIERS_SUGGEST_SPEC = spec([...COMMON_FLAGS, { name: "--yes", takesValue: false }]);

// `profile` does not accept the common `--profile`/`--no-input` flags,
// unlike every other implemented command — a deliberate command-specific
// choice, not an oversight.
export const PROFILE_SPEC = spec(
  [],
  [
    { name: "action", required: true, choices: ["list", "create"] },
    { name: "name", required: false },
  ],
);

export const AUTH_SPEC = spec(
  [...COMMON_FLAGS, { name: "--yes", takesValue: false }],
  [
    {
      name: "action",
      required: true,
      choices: ["status", "enable", "disable", "login", "logout", "prefer"],
    },
    { name: "value", required: false },
  ],
);

// `skill` does not accept the common `--profile`/`--no-input` flags; its
// only implemented sub-action is `export` (dest `skill_cmd`) — anything
// else is left to cli.ts's existing "skill supports only `export`" error
// path, unchanged.
export const SKILL_SPEC = spec([], [{ name: "skill_cmd", required: true, choices: ["export"] }]);
export const SKILL_EXPORT_SPEC = spec(
  [{ name: "--to", takesValue: true }],
  [{ name: "name", required: true }],
);

/** Global integrations: no Lohra profile/provider flags or credential loading. */
export const SKILLS_SPEC = spec(
  [],
  [
    { name: "action", required: true, choices: ["add", "remove"] },
    { name: "client", required: true },
  ],
);

// `"notices"` is APPENDED last, never inserted earlier: the invalid-choice
// error text is built by joining this array (`arg-validation.ts`'s
// `invalidChoice` case), and `tests/workflow-audit-live.test.ts`'s
// `toContain('...choose from list, watch, audit')` is a prefix-substring
// check that only survives with this exact order. `.concat(...)` (never a
// 4th literal inside the array below) also keeps
// `scripts/mutations/workflow-audit-live-mutants.ts`'s
// `M9-workflow-run-accepted` byte-exact anchor on the array literal itself
// intact — issue #402's Files never include `scripts/`.
export const WORKFLOW_SPEC = spec(COMMON_FLAGS, [
  {
    name: "workflow_cmd",
    required: true,
    choices: ["list", "watch", "audit"].concat("notices", "templates"),
  },
]);
// A known action is parsed against the child spec (`cli.ts` `resolveParse`),
// not against `WORKFLOW_SPEC`. Help still reads the parent, which already
// spreads `COMMON_FLAGS`, so the children must too — otherwise
// `lohra workflow <cmd> --profile X` is an unknown flag (rc 2).
export const WORKFLOW_LIST_SPEC = spec([
  ...COMMON_FLAGS,
  { name: "--limit", takesValue: true, type: "int" },
]);
export const WORKFLOW_WATCH_SPEC = spec(
  [
    ...COMMON_FLAGS,
    { name: "--last", takesValue: false },
    { name: "--poll", takesValue: true, type: "finiteFloat" },
    { name: "--events", takesValue: false },
  ],
  [{ name: "run_id", required: false }],
);
export const WORKFLOW_AUDIT_SPEC = spec(
  [
    ...COMMON_FLAGS,
    { name: "--node", takesValue: true },
    { name: "--event", takesValue: true },
    { name: "--sub-id", takesValue: true },
    { name: "--segment-id", takesValue: true },
    { name: "--attempt", takesValue: true, type: "int" },
    { name: "--after-seq", takesValue: true, type: "int" },
    { name: "--snapshot-seq", takesValue: true, type: "int" },
    { name: "--limit", takesValue: true, type: "int" },
  ],
  [{ name: "run_id", required: true }],
);
export const WORKFLOW_NOTICES_SPEC = spec(
  [
    ...COMMON_FLAGS,
    { name: "--ack", takesValue: true },
    { name: "--all", takesValue: false },
    { name: "--after-seq", takesValue: true, type: "int" },
    { name: "--json", takesValue: false },
  ],
  [{ name: "run_id", required: false }],
);

// Issue #973: `lohra workflow templates` — the library with its scoreboard.
export const WORKFLOW_TEMPLATES_SPEC = spec([
  ...COMMON_FLAGS,
  { name: "--json", takesValue: false },
]);

export const UPDATE_SPEC = spec([
  { name: "--check", takesValue: false },
  { name: "--reinstall", takesValue: false },
  { name: "--yes", takesValue: false },
]);

/** One phrase per declared flag, keyed by its `--name` — read by
 * `renderHelp` in `arg-validation.ts` to print `--help`. Every flag that
 * appears in a `*_SPEC` above must have an entry here; `renderHelp` throws
 * rather than printing a blank description if one is missing. */
export const FLAG_HELP: Readonly<Record<string, string>> = {
  "--profile": "use a named profile instead of the active one",
  "--no-input": "never prompt (headless/CI)",
  "--json": "print machine-readable JSON instead of text",
  "--task": "supervision task reference from status",
  "--revision": "decision revision from status, or none for the first decision",
  "--minutes": "whole minutes until the approved deadline",
  "--restarts": "maximum approved restarts",
  "--tokens": "maximum approved tokens",
  "--confirm-local-result": "  authorize confirmation of the complete local contract result",
  "--wait-ms": "wait up to 30000 ms before rechecking the result (run only)",
  "--pending-effects": "list only local chat sessions with pending effects (no provider checks)",
  "--model": "override the model for this run",
  "--provider": "override the provider for this run",
  "--session": "select an existing session by id",
  "--no-tools": "disable tool calls for this run",
  "--yolo": "skip the tool-call confirmation prompt",
  "--max-parallel": "maximum tool calls to run at once",
  "--max-iterations": "maximum agent loop iterations",
  "--verify": "require a local JSON contract to validate the delivered file",
  "--terminal-mac": "restrict terminal writes to the current directory and deny network on macOS",
  // renderHelp usa padEnd(20). Esta opção é mais longa e precisa do separador.
  "--terminal-mac-timeout": " limit each --terminal-mac command to 1–30 seconds (default 30)",
  "--ack-effects": "with --session, acknowledge a resolved effect ID only (no model or tools)",
  "--port": "TCP port to listen on",
  "--insecure": "bind without the local auth token",
  "--interval": "run every N minutes",
  "--cron": "run on a 5-field cron schedule",
  "--at": "run once, N seconds from now",
  "--name": "the job's display name",
  "--prompt": "the prompt the job sends",
  "--host": "address to bind",
  "--no-open": "accepted for the desktop launcher; this dashboard never opens a browser (no-op)",
  "--tools": "comma-separated list of tools to enable",
  "--yes": "assume yes to any confirmation",
  "--to": "destination directory for the export",
  "--limit": "maximum number of rows to show",
  "--last": "watch the most recent run",
  "--poll": "seconds between polls",
  "--events": "also follow the run's audit ledger, one line per event",
  "--node": "filter by node id",
  "--event": "filter by event type",
  "--sub-id": "filter by sub-run id",
  "--segment-id": "filter by segment id",
  "--attempt": "filter by attempt number",
  "--after-seq": "only events after this sequence number",
  "--snapshot-seq": "only the snapshot at this sequence number",
  "--ack": "acknowledge a notice by its id",
  "--all": "also show already-acknowledged notices",
  "--check": "fetch and report without moving HEAD",
  "--reinstall": "run npm install when dependency files changed",
};

export const COMMANDS = [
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
  "watch",
  "supervise",
] as const;

/** One-line summary per top-level command, read by `cli.ts` for both
 * `lohra --help` (the full command list) and `lohra <command> --help`
 * (the header line above that command's own options). */
export const COMMAND_SUMMARY: Readonly<Record<string, string>> = {
  init: "set up Lohra: pick a provider and write the profile config",
  doctor: "check whether the current profile can actually run",
  chat: "send one prompt to the agent and print the result",
  dashboard: "run the interactive terminal dashboard",
  serve: "run the OpenAI-compatible HTTP server",
  cron: "manage scheduled jobs",
  workflow: "look at workflow runs (reads the durable state; no LLM)",
  models: "list models available to the current provider",
  tiers: "list or suggest model tiers for the current provider",
  profile: "list or create named profiles",
  auth: "manage authentication for the current profile",
  skill: "export a bundled skill to a directory",
  update: "check or fast-forward the installed Lohra git checkout",
  skills: "add/update or remove the managed Lohra skill for a client",
  learn: "inspect or retire notes for future sessions of this profile",
  watch: "acompanhar a atividade local de sessões, agentes e ferramentas",
  supervise: "inspect and supervise recovery of a local result",
};

/** Sub-action descriptions for the dispatcher-style commands (`--help`
 * lists these under "commands:", one line each). Declared with `as const`
 * so member access (`SUBCOMMAND_HELP.tiers`) is a known property, not an
 * index-signature lookup that could be `undefined`. */
export const SUBCOMMAND_HELP = {
  learn: {
    list: "list active notes with their originating session",
    retire: "retire a note by ID: lohra learn retire <id>",
  },
  cron: {
    list: "list scheduled jobs",
    add: "schedule a new job",
    remove: "delete a job",
    pause: "disable a job without deleting it",
    resume: "re-enable a paused job",
  },
  workflow: {
    list: "list workflow runs",
    watch: "follow a running workflow",
    audit: "inspect the event log of one run",
    notices: "list or acknowledge durable operator notices",
    templates: "list workflow templates with their run scoreboard",
  },
  tiers: {
    list: "list configured tiers",
    suggest:
      "confirm creation or pass --yes, never overwrite. --no-input previews only, even with --yes",
  },
  profile: {
    list: "list existing profiles",
    create: "create a new profile",
  },
  auth: {
    status: "show the current auth state",
    enable: "turn on subscription auth",
    disable: "turn off subscription auth",
    login: "start the OAuth login flow",
    logout: "clear stored OAuth credentials",
    prefer: "set the preferred auth route",
  },
  skills: {
    add: "install or update the bundled TypeScript kit for a client",
    remove: "remove only the intact managed Lohra installation",
  },
  skill: {
    export: "write a bundled skill's files to a directory",
  },
} as const;
