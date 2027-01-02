# lohra-ts

[![ci](https://github.com/marcelusfernandes/lohra-ts/actions/workflows/ci.yml/badge.svg)](https://github.com/marcelusfernandes/lohra-ts/actions/workflows/ci.yml)

lohra-ts is a headless TypeScript agent runtime. One package gives you a CLI, a local gateway and dashboard, durable workflows, cron, MCP tools, and a skill kit for Claude, Codex, OpenCode, and Pi. The npm package is `lohra-ts`. The command it installs is `lohra`.

The package does not bundle or call Python. Since 2026-09-04 it is developed on its own, apart from the historical Python Lohra.

## Install

Use Node.js 22 on macOS or Linux. The package declares `engines.node` as `>=22` so newer Node versions can install it. CI tests Node 22 only and runs the test suite on Linux and macOS.

```bash
npm i -g lohra-ts
lohra --version
lohra doctor
```

Current version: `0.9.0`. Changes since `0.1.0` are in the CHANGELOG.

### Install a development build from main on macOS

Use a full clone and export the main revision you want to install. Packages from this channel show a version such as `lohra 0.9.0-dev.706+bea9b79f`. Packages installed from the public npm registry show the official version, such as `lohra 0.3.0`.

```bash
git fetch origin main
stage="$(mktemp -d)"
npm run export:main -- "$stage/source"
npm run pack:main -- "$stage/source" "$stage"
npm install -g --prefix "$stage/install" "$stage"/lohra-ts-*.tgz
"$stage/install/bin/lohra" --version
```

The prefix in this example lets you try the build alongside your regular installation. The version identifies the installed package even when run outside the checkout. See the development packages section in the [release guide](docs/release.md) to export a specific revision or carry the source export to a Mac without Git history.

Windows is in progress and is not a supported platform. A green Linux run is not a Windows promise. What the runtime already does with a Windows home, credentials, and generated images is in [docs/windows-home.md](docs/windows-home.md).

If the Python Lohra is also on `PATH`, the first `lohra` wins. `lohra doctor --json` is this runtime's own report.

On macOS and Linux, `npm run pack:check` verifies that the package installs with prebuilt binaries for `better-sqlite3` and `node-pty`. For [#1000](https://github.com/marcelusfernandes/lohra-ts/issues/1000), the same check also passed manually on Node 24 on both platforms (arm64).

## First session

On a TTY, `lohra init` asks two separate questions and writes nothing until both are answered. First, mark any of Claude (Anthropic API key), Codex (subscription), and OpenRouter. If OpenRouter needs a key, the next prompt is the hidden `OPENROUTER_API_KEY`. If Claude needs a key, the prompt after that is the hidden `ANTHROPIC_API_KEY`. Existing keys stay in place and are not printed. Codex reuses the current subscription consent and does not start a login. Without a valid local login, Codex stays pending and cannot be the default. You then pick one usable provider as the default. An Anthropic API default ends as `lohra auth prefer api_key` even when Codex is also enabled. A Codex default requires that subscription consent.

The second question marks skill clients (Claude Code, Codex, OpenCode, and Pi) with the same keyboard selector. Terminal answers are hidden. Ctrl+C or EOF stops setup and writes nothing. A save or install failure is reported and does not write the init success marker.

`lohra init --no-input`, or a run whose stdin is not a terminal, only prints the report and writes nothing.

```bash
lohra init
lohra chat "What is in this directory?"
```

`lohra chat` runs one turn. `--json` prints a machine-readable result. To continue, use the `session_id` from the JSON or the ID printed on stderr with `lohra chat --session ID "Continue where you left off."`.

If the final answer hits the token limit, `chat` saves the turn, keeps any partial text on stdout and exits with code 1. The JSON reports `"stop_reason": "length"`, `"completed": false` and an `error` explaining the limit. It preserves the available output, tool results, usage and cost. Lohra does not automatically retry the turn or replay its tools.

**On `main` after 0.3.0**, `chat` can check a delivered file and recover an interrupted turn:

- `--verify CONTRACT.json` makes the exit code depend on the file you asked for. See [requiring a file from chat](docs/aceite-chat.md).
- If a turn is cut off after a tool may have acted, the session stays protected so its effects are not repeated. `lohra doctor --pending-effects` lists those sessions without calling a provider. After you confirm the outcome yourself, `lohra chat --session ID --ack-effects EFFECT_ID` releases one. See [recovering an interrupted chat](docs/chat-retomada-segura.md).

`--profile NAME` keeps sessions, memory and skills apart. A profile with no `auth.json` of its own uses the route `lohra init` saved in `~/.lohra/auth.json`. That covers an API key and a Codex CLI login (`codex login`). `lohra auth enable|disable|prefer --profile NAME` gives it its own route. Lohra's own login (`lohra auth login`) is per profile and is not inherited.

On the Codex subscription route, `chat` checks `--model`, then `LOHRA_MODEL_OPENAI_CODEX`, then the active profile or top-level `model` in `~/.codex/config.toml`, then Codex's own default in `models_cache.json`. Lohra only reads these files.

If you have a login but no default model, `lohra init` saves your preference and reports the missing model. `lohra doctor --json` exits with code 2, `environment.usable: false` and a `codex_model` check. Set `model` in the config or run `codex` once to create the catalog, then run `lohra doctor` again. You can also pass `--model` for one turn. Without a model, `chat` stops before calling the network. See [how Lohra detects providers](docs/provedores-deteccao.md).

A workflow does not start from the CLI. There is no `lohra workflow run`. Ask for one in a turn; the agent calls `run_workflow`. The smallest spec is one `agent` node:

```json
{
  "meta": { "name": "note" },
  "nodes": [
    {
      "id": "draft",
      "type": "agent",
      "prompt": "Write a one-paragraph note about this repository."
    }
  ]
}
```

Then read the durable run from any terminal, against the same state database:

```bash
lohra workflow list
lohra workflow watch RUN_ID
lohra workflow audit RUN_ID
lohra workflow templates
```

Copy the full run ID from the first column of `list` into `watch` or `audit`. During a run, `tokens pending` means the current spend has yet to settle. A `partial` value includes the balance carried into a resumed run.

The examples above inspect saved state. The five `workflow` subcommands (`list`, `watch`, `audit`, `notices`, and `templates`) accept `--profile NAME`. None calls a model or resumes a run. For example, use `lohra workflow list --profile work` to see runs from that profile.

`lohra workflow notices --ack ID --profile work` records an acknowledgment in the profile's SQLite database. The notice disappears from the default listing and remains visible with `lohra workflow notices --all --profile work`.

### Follow live activity from another terminal

Run `lohra watch` to follow chats, direct delegations, and workflow steps in the same local profile. The monitor shows each session separately, with a task tree, tool calls, and a timeline.

```bash
lohra watch --profile work
lohra watch --profile work --session 'PUBLIC_UUID'
lohra watch --profile work --json
```

Copy the full public UUID under the session heading in the observed state. Paste it between single quotes, keeping any line breaks and indentation. On Node 22, use 22.15 or later so Watch can reopen a WAL-mode database even when the auxiliary files are absent. Ctrl+C closes the monitor while the sessions keep running. Use `lohra workflow watch RUN_ID --events` for the durable audit of one workflow. [Watch output and limits](docs/lohra-watch.md) · [Watch startup and measurement](docs/abertura-do-watch.md)

### Check the result before saving a template

`complete` describes the engine's execution. Use [delivery contracts](docs/workflow-delivery.md) to require input data, a typed result or a text file written by a specific agent. Check `delivery_status` in `workflow_status`. A run without an output contract can finish as `complete` with an `unverified` delivery. Even a `validated` result still needs a business check before you report success or save a template.

`workflow_save` saves the spec of a `complete` run under a new `ref`. References like `${args.csv}` populate the template's `inputs`. To reuse it, pass that reference as `template` to `run_workflow`. To adapt it, fetch the original with `workflow_templates({name})`, run the edited spec and pass the original `{ref, hash}` as `revises` when saving the new edition. Lohra records the link in `meta.origin.revises`.

`lohra workflow templates --profile work --json` shows totals by reference and a separate breakdown by revision hash. Use the same profile that ran the workflow. Both the CLI and `workflow_templates` report `stats.delivery` counts for `validated`, `failed` and `unverified` at each level. Historical runs without a verdict count as `unverified`.

**On `main` after 0.3.0**, each [template revision](docs/workflow-lifecycle.md) starts in `trial`. Two consecutive validated deliveries without intervention make it `active`. Two consecutive failures make it `demoted`. Check `lifecycle` and the optional `fallback` in the JSON output. Lohra recommends the nearest active ancestor it can verify by reference and hash. Your explicit choice takes priority. Saving a new revision still requires `workflow_save`.

Workflow leaves cannot use the terminal in the [workflow sandbox](docs/workflow-sandbox.md). A [`tool_less: true` leaf](docs/workflow-tool-less.md) has no operational tools, including on retries. Pass the data it needs as input.

How to choose a node, how refs work, and how to read `complete`, `degraded`, `failed`, and `paused`: [assets/skills/workflow-authoring/SKILL.md](assets/skills/workflow-authoring/SKILL.md). `switch`, `loop` (required `max_rounds`, 1 to 16), fail-closed `escalate`, and model-free `call` (`read_file` or `web_fetch` only): [assets/skills/workflow-authoring/flow-control/SKILL.md](assets/skills/workflow-authoring/flow-control/SKILL.md). The same behavior is summarized in [docs/workflow-supervision.md](docs/workflow-supervision.md).

### Notes across sessions

Only the orchestrator can call `learn` to record lessons, facts and corrections. After a turn, Lohra curates the notes locally and deduplicates identical entries by type and text. New sessions in the same profile can receive up to eight recent notes in `<learned>`, within an 8,192-byte limit. Treat them as unverified observations. Avoid secrets and use separate profiles for unrelated projects.

Use `lohra learn list --profile work` to see each note and its source session. Replace `NOTE_ID` in `lohra learn retire NOTE_ID --profile work` with an ID from that list. Retirement affects future sessions. Existing sessions keep their original prompts. See [how notes are stored](docs/learn.md).

## Surfaces

The public top-level commands, in help order, are `init`, `doctor`, `chat`, `dashboard`, `serve`, `cron`, `workflow`, `models`, `tiers`, `profile`, `auth`, `skill`, `update`, `skills`, `learn`, `watch`, and `supervise`.

| Command                  | What it is                                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `init`, `doctor`, `chat` | Set up, check the profile, take one turn.                                                                                      |
| `dashboard`              | Local HTTP and WebSocket gateway. It prints a URL and does not open a browser.                                                 |
| `serve`                  | OpenAI-compatible HTTP server.                                                                                                 |
| `cron`                   | Scheduled jobs: `list`, `add`, `remove`, `pause`, `resume`.                                                                    |
| `workflow`               | Read durable runs. It does not start one.                                                                                      |
| `models`, `tiers`        | Models and tiers for the current provider.                                                                                     |
| `profile`, `auth`        | Named profiles, and API-key or Codex-subscription auth.                                                                        |
| `skill`, `skills`        | Export one bundled skill, or install the managed kit into a client.                                                            |
| `update`                 | On an npm install, compare with the public registry. On a git checkout, fast-forward only.                                     |
| `watch`                  | Follow local sessions, agents, and tools live.                                                                                 |
| `supervise`              | Inspect a local recovery and record consent, pause, cancellation, or revocation. [Command guide](docs/supervisao-local-mac.md) |
| `learn`                  | [List notes and their origin or retire a note from future sessions](docs/learn.md).                                            |

How `doctor` and `chat` choose a provider when you pass no `--provider`: [docs/provedores-deteccao.md](docs/provedores-deteccao.md).

### Default models by provider

Keep your preferences in `<base>/.env`. The base is `~/.lohra` on macOS and Linux or `%LOCALAPPDATA%\lohra` on Windows. Set `LOHRA_HOME` in your shell to choose another base. All profiles share this file and the optional `.langfuse.env` beside it. Both files stay in place across package updates.

Add one `LOHRA_MODEL_<PROVIDER>` entry per provider. Use the canonical provider name in uppercase and replace punctuation with underscores. For example, `or` and `openrouter` both use `LOHRA_MODEL_OPENROUTER`. The Codex subscription route is `openai-codex`, separate from the `openai` API route. Replace the placeholders with model IDs available to you.

```dotenv
LOHRA_MODEL_OPENROUTER=<vendor>/<model>
LOHRA_MODEL_OPENAI_CODEX=<codex-model>
LOHRA_MODEL_OPENAI=<api-model>
```

For `chat` and `dashboard`, `--model` takes priority. Otherwise, Lohra checks the selected provider's variable, then uses its usual default. A shell variable overrides the same key in `.env`. Lohra trims the preference and treats a blank value as absent. These settings leave provider selection and authentication unchanged.

Delegated tasks use the same preference when they need a provider's default model. An explicit or inherited model takes priority. Where `lohra init` uses `LOHRA_MODEL` to suggest a model, the provider preference takes priority.

### Workflow model tiers

Run `lohra models` to see available models. Preview the active profile's provider, proposed tiers and file path, then confirm with `y` at the prompt and check the saved choices.

```bash
lohra tiers suggest --no-input
lohra tiers suggest
lohra tiers list
```

For unattended creation, use `lohra tiers suggest --yes` in place of the interactive command. `--no-input` always previews, even with `--yes`. Without `--yes`, declining, reaching end of input or running without a terminal leaves the file untouched.

The default profile stores `workflow_tiers.json` in `<base>/`. Append `--profile demo` to each command to use `<base>/profiles/demo/`. If the file already exists, even if incomplete or invalid, `--yes` preserves it. Run `lohra tiers list` to inspect the saved tiers or locate the error, then edit the file manually.

Lohra only creates the file when it finds all three tiers. If a tier shows `no suitable model`, check the provider's catalog with a command such as `lohra models --provider openrouter`. Lohra leaves missing tiers unfilled and reports any catalog error.

Use `small` for light tasks, `medium` for drafts and `big` for review. A node's explicit `model`, `provider` and `effort` override the corresponding tier fields. To give nodes without a `model` or `tier` a default, add `"execution": "small"` manually. The orchestrator keeps its own model. For an OpenRouter example, see “Modelos por função no workflow” in the [workflow guide](docs/workflow-supervision.md).

### Clients

`lohra skills add` copies this package's skill kit into a client. It does not install the client, and it does not change Lohra's provider.

```bash
lohra skills add "Claude Code"
lohra skills add Codex
lohra skills add OpenCode
lohra skills add Pi
```

`Claude` is accepted. Names are case-insensitive. Paths, updates, and removal: [docs/skills-management.md](docs/skills-management.md). `lohra init` asks for those clients with the keyboard after the provider step.

### OpenRouter sessions in Langfuse

Configure [OpenRouter Broadcast for Langfuse](https://openrouter.ai/docs/guides/features/broadcast/langfuse) for your OpenRouter key. Set `LOHRA_OPENROUTER_TRACE=1` in the environment or in the `.env` file at the base of your Lohra home, then restart the dashboard if it is running. Broadcast alone requires no Langfuse credentials in Lohra. Unset the flag or set it to `0` to stop adding correlation fields and disable direct export. OpenRouter controls Broadcast itself.

Run `lohra chat --provider openrouter --json "Say hello"`, then use the returned local session ID in `lohra chat --provider openrouter --session ID "Say goodbye"`. Look for two `lohra.turn` traces in one [Langfuse session](https://langfuse.com/docs/observability/features/sessions). The dashboard uses the same correlation for streaming chat. Within each turn, model calls around tools are named `lohra.generation.1`, `lohra.generation.2`, and so on. A compaction call on the same model transport is named `lohra.summary.1`.

Only OpenRouter Chat Completions requests from the conversation runtime receive these fields. The exported `session_id` is `lohra-` plus the SHA-256 digest of the local ID. It stays linkable across turns, so avoid predictable or personal IDs. Trace IDs are random. The added names and IDs contain no prompt or tool content. Review Broadcast's capture settings before use. Its Privacy Mode excludes prompts, completions and provider error text while retaining metadata, usage, costs and timing.

#### Check child generations

Children launched by tools inherit the root turn's tracing setting, even in background workflows. With tracing enabled, their OpenRouter calls share the root session and the initiating turn's `lohra.turn` trace. OpenRouter Broadcast delivers these generations. Enabling tracing does not backfill earlier turns. Lohra's optional OTLP exporter adds no separate subagent spans.

Look for `lohra.child.<node>.<attempt>.generation.<n>` or `lohra.reviewer.<node>.<attempt>.generation.<n>`. The opaque node token stays the same when a workflow retries that node. Each new run gets a fresh attempt token. The number `n` tracks model iterations within the attempt, so one child can produce several generations. Compaction on the same transport uses the same prefix with `summary.1` in place of `generation.<n>`.

1. Start a fresh `lohra chat --provider openrouter --json` session with a synthetic task that runs a workflow with at least two children. Use OpenRouter for every model, wait for the workflow to finish and keep the returned local session ID private.
2. Open the active profile's `state.db` read-only. Bind `:root` to that local ID to total the coordinator's and children's recorded calls by model. Use completed runs with reported usage, since a turn without usage does not increment the local counter.

   ```sql
   SELECT model, SUM(api_call_count) AS calls
   FROM sessions
   WHERE id = :root OR parent_session_id = :root
   GROUP BY model;
   ```

3. In Langfuse, open the pseudonymized root session and check all its traces. Group `GENERATION` observations by model and count distinct observation IDs across all pages. Compare each total with SQLite. If counts are low, allow time for Broadcast ingestion and query again before reporting a gap. Share only aggregate counts, keeping IDs and credentials private.

#### Optional MCP spans and token limit warnings

For direct export from `lohra chat --provider openrouter`, keep `LOHRA_OPENROUTER_TRACE=1` in your shell or the [base `.env`](#default-models-by-provider). Create a separate `<base>/.langfuse.env` with the keys and cloud origin of the same Langfuse project you use for Broadcast.

```dotenv
LANGFUSE_PUBLIC_KEY=<public-key>
LANGFUSE_SECRET_KEY=<secret-key>
LANGFUSE_BASE_URL=<cloud-origin>
```

Use `https://cloud.langfuse.com`, `https://us.cloud.langfuse.com`, `https://jp.cloud.langfuse.com` or `https://hipaa.cloud.langfuse.com` for the origin. `LANGFUSE_HOST` is an alias used when `LANGFUSE_BASE_URL` is unset.

If your shell or the base `.env` defines any of these four variables, even an empty one, Lohra skips `.langfuse.env` entirely. Supply the complete configuration in one place. Missing or invalid settings leave direct export off and the chat turn continues.

Only the exporter reads `.langfuse.env`, and only for OpenRouter turns with tracing enabled. It looks in the base directory shared by all profiles and ignores copies in the working directory or profile directory. The dashboard uses Broadcast only.

Each MCP call adds a `lohra.mcp` tool span to the turn's trace with duration, status and `resultBytes` when available. Failed calls carry the `ERROR` level. A model response ending in `length` adds a `lohra.finish.length` warning event. Other tools and subagent hierarchies have no dedicated spans.

Direct export omits tool names, arguments, result content, raw errors and local session IDs. Export failures produce a warning and leave the turn's outcome unchanged.

### MCP tools

When `chat` starts with tools enabled or `dashboard` starts, Lohra reads `mcp.json` from the active home. The default is `~/.lohra/mcp.json` on macOS and Linux or `%LOCALAPPDATA%\lohra\mcp.json` on Windows. `LOHRA_HOME` overrides that base. With `--profile work`, put the file in `<base>/profiles/work/mcp.json`. Restart the session after editing it.

Choose the entries you need and replace the example paths or URL with your own.

```json
{
  "mcpServers": {
    "local": { "command": "node", "args": ["/absolute/path/to/server.mjs"] },
    "catalog": { "url": "https://example.org/mcp" }
  }
}
```

- **stdio** starts a local process. Only configure executables you trust. Use an array of string arguments and, if needed, a string-to-string `env` object. The SDK passes a limited set of system environment variables to the process.
- **Streamable HTTP** connects to the configured URL. For services requiring OAuth or custom headers, use a trusted external client that handles authentication and exposes a local stdio server. Complete sign-in there before starting Lohra. Keep credentials out of URLs and configuration files.
- A tool named `lookup` on `catalog` appears as `mcp_catalog_lookup`. Initialization, discovery and each call have separate 30-second deadlines. Discovery accepts up to 32 pages and 1,024 tools per server. Session shutdown closes the local process or HTTP transport and requests termination of stateful HTTP sessions.

A missing file enables no servers. Invalid configuration produces a warning and skips the file. If a configured server fails to connect or list tools, startup fails before registration. Use `"disabled": true` on an entry to skip it. `lohra doctor` checks the file without connecting to the servers.

Lohra sends the model up to 8,192 UTF-8 bytes per MCP result, including the JSON envelope. Larger results become previews marked with `truncated`, `untrusted` and `original_bytes`. When possible, the preview includes metadata and a sample of the first records in each list. Token estimates, resumed turns and conversation summaries use the same preview.

The local session database and `tool_calls` in `lohra chat --json` retain the full result. Check the local output when you need records beyond the sample.

### Library

`import "lohra-ts"` exports `ConversationRuntime`, `SqliteConversationRepository`, `SessionRepository`, and `openStateDatabase`. The import does not open a database, read credentials, start the CLI, or connect to a provider. You pass the state path, the model transport, and the tools.

## Not in 0.3.0

- **Windows as a supported platform.** Milestone 25 hardening is paused while the project focuses on macOS. The Windows CI jobs (`windows-checks`, `windows-consumer`) no longer run on pull requests; they run only on manual dispatch (`workflow_dispatch`).
- **A terminal UI.** The Ink TUI is not shipped (milestone 23 is still the open investigation). `dashboard` is the local gateway, not that UI.
- **Automatic template promotion.** The published 0.3.0 package reports historical counts. The revision states described above arrived on `main` after that release.

## More

- [CHANGELOG.md](CHANGELOG.md) — merges since published npm `0.1.0`
- [docs/release.md](docs/release.md) — how a version is cut and published
- [docs/skills-management.md](docs/skills-management.md)
- [docs/provedores-deteccao.md](docs/provedores-deteccao.md)
- [docs/system-prompt.md](docs/system-prompt.md)
- [docs/workflow-supervision.md](docs/workflow-supervision.md)
- [docs/workflow-audit.md](docs/workflow-audit.md)
- [docs/windows-home.md](docs/windows-home.md)
- [docs/gate-decision-t22.md](docs/gate-decision-t22.md)
- [docs/adr/0003-native-wire-format.md](docs/adr/0003-native-wire-format.md)

The owner chose `typescript-mainline` for this runtime in [docs/gate-decision-t22.md](docs/gate-decision-t22.md) (2026-09-03). Live provider and SDK smokes remain `NOT_MEASURED` without credentials.

## License

[MIT](LICENSE).
