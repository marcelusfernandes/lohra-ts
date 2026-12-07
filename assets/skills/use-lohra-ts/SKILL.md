---
name: use-lohra-ts
description: TRIGGER — delegate substantial, self-contained project work to lohra-ts (the TypeScript agent runtime in this repository, not the Python `lohra`) via its CLI, or resume/inspect one of its durable `run_workflow` runs. Do NOT load for a single tool call you can do yourself, for `delegate_task`, or when the user only asked what lohra-ts or a workflow is.
---

# Delegate work to lohra-ts

lohra-ts is an independent, tool-using CLI agent — this repository's own
runtime, not the Python `lohra`. Give it the outcome and the boundaries; let
it choose the tools, the implementation, and the validation steps.

## Name collision, resolved before the first call

Both runtimes install a binary literally named `lohra` (this package's
`package.json` declares `"bin": {"lohra": "dist/cli.js"}`) — whichever one a
`PATH` resolves first answers to that name. Run `lohra doctor --json` before
delegating: the profile, model catalog and error text it reports are
lohra-ts's own. If a machine keeps both runtimes installed, resolve the
collision with an explicit path or a dedicated shell alias — a `--profile`
only changes which config the SAME binary reads, never which binary runs.

## Run the delegation

1. Work from the root of the target project so lohra-ts can read its
   `AGENTS.md`/`CLAUDE.md`, its memory, and its project skills.
2. Formulate a task with only the non-negotiable context:
   - the desired outcome;
   - the allowed scope (especially for code changes);
   - what counts as done.
3. Invoke in structured, tool-enabled mode:

   ```bash
   lohra chat --profile "ts-<project>" --no-input --json "<task>"
   ```

   `--no-input` is the headless guarantee: under `--json` lohra-ts already
   never reads stdin or prompts, and this flag turns any remaining
   confirmation into a fast failure instead of a hang. A dedicated
   `--profile` separates sessions, memory and learned notes from other profiles.
   New sessions in that profile may receive notes from earlier work, even
   across projects. Verify those observations against current evidence.
   Until it has an
   `auth.json` of its own, a new profile uses the provider route chosen in
   `lohra init`. That is enough to chat right after setup when the default
   is an API key or a Codex CLI login (`codex login`). Lohra's own login
   (`lohra auth login`) is per profile and is not inherited — run
   `lohra auth login --profile ts-<project>` (or `codex login`) before the
   first chat on that profile.

4. Add `--yolo` only when the user has explicitly authorized lohra-ts to run
   commands and edit files without interactive approval. Without it, a
   recognized dangerous command (a recursive delete, a raw write to a block
   device, a permission change to world-writable, a fork bomb, piping a
   download into a shell, a destructive SQL statement, …) is auto-denied and
   surfaces as that tool call's own error — it never hangs waiting for a
   human under `--json`. Never infer that authority from a request to merely
   analyze or recommend.

5. `--provider` selects the route. `--model` takes priority over the route's
   `LOHRA_MODEL_<PROVIDER>` preference in the shell or base `.env`.
   On the Codex subscription route, without `--model` or a nonblank
   `LOHRA_MODEL_OPENAI_CODEX`, Lohra checks the user's Codex config (`model =` in
   `$CODEX_HOME/config.toml`) or, if unset, Codex's own default from
   `models_cache.json`. lohra-ts does not pin a model name of its own. If
   neither is present, the command exits before any network call and tells
   you to set `model`, pass `--model`, or run `codex` once. `--max-parallel`
   caps how many tool calls lohra-ts runs at once (default 4).
   `--max-iterations` raises the agent-loop ceiling above its default of
   90 — raise it, not any timeout, if a long task dies with
   `max_iterations (N) reached`: that error counts tool-call rounds, not
   wall-clock time.

## Verify the delegation

Treat a run as successful only when all of these hold:

- the CLI exits with code `0`;
- the JSON envelope has `error: null`;
- for a task that inspects, implements, tests, or researches project state,
  at least one `tool_calls` entry is present — a zero-tool response is not
  project-specific evidence, even when the prose reads like one.

Independently inspect the changed files and re-run the relevant validation
before presenting delegated work as complete. Include the `session_id`,
the tools used, and the validation result in the handoff.

## Continue a useful session

Reuse the returned `session_id` only when a follow-up turn genuinely needs
the same lohra-ts context:

```bash
lohra chat --profile "ts-<project>" --no-input --json --session "<session_id>" \
  "Address the failed test and rerun the focused validation."
```

Start a fresh session for an unrelated task.

## Long-running work: workflows

A delegated task may call `run_workflow`. Inspect its durable state using
the same profile as the chat. These five commands never call a model.

```bash
lohra workflow list --profile "ts-<project>"
lohra workflow watch "<run_id>" --events --profile "ts-<project>"
lohra workflow audit "<run_id>" --profile "ts-<project>"
lohra workflow notices --all --profile "ts-<project>"
lohra workflow templates --profile "ts-<project>"
```

The examples above query saved state. To acknowledge a notice, use
`lohra workflow notices --ack ID --profile "ts-<project>"`. This records
the acknowledgment in SQLite. The notice remains visible with `--all`.

`list` and `watch` show why a run paused. No `workflow` subcommand resumes
a run or calls a model. Ask to resume in the same chat or start a fresh
`lohra chat --profile "ts-<project>" --no-input --json "resume run <run_id>"`.
Resuming can reuse cached results. A changed prompt, schema or route can
make a previously completed cell run again. Check `workflow_preview` first.

The template scoreboard groups runs by reference and revision hash. Verify
the inputs and outputs before reporting success or saving an edition.
Even a `complete` run can miss the requested work if an input file was absent.

## Minimal user-facing request

The user should be able to say:

> Use lohra-ts to inspect this project and implement the safest high-value
> reliability improvement. Keep changes scoped to the project and validate
> the result.

Do not require the user to name tools, flags, files, or an implementation
plan unless those details genuinely define the intended outcome.
