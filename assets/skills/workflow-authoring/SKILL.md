---
name: workflow-authoring
description: Choose, size and author a dynamic workflow spec for run_workflow, and read its rollup honestly. Load this before authoring any workflow — it covers which node type fits which task shape, the parallel-vs-pipeline barrier trap, how much fan-out and verification a request actually deserves, schemas and refs, and what complete/degraded/failed/paused really mean. Do NOT load for a single-leaf task, for `delegate_task`, or when the user only asked what a workflow is — none of those ever call `run_workflow`.
version: 1.0.0
---

# Authoring dynamic workflows

`run_workflow` runs a declarative DAG of isolated sub-agents. Use it for wide,
adversarial or resumable work. Handle simple tasks yourself when a few tools suffice.

## Decide what the host must verify

Before choosing nodes or a template, map the requested results to the source data.
For calculations on records, require `meta.contracts.checks` for **each** supported
result, even when authoring from scratch. In a triage, check the actual IDs in
each group and each requested label filter as well as the total. A schema only
checks shape. A second opinion or a leaf saying it checked itself cannot prove a total.

Read the original rows yourself. Send `args` alongside `spec`. Set each source key in
`args` to an array of JSON objects, never a path, encoded string, summary or another leaf's answer.
Keep every row and verify any projection against the source. Give each producer
an object `schema` with the checked fields required and its source in the prompt.
Use a unique (existing `node`, direct output `field`) pair per rule. `input` names
a direct key of `args`. Use own fields only, without paths, expressions or extra keys.

- `count` counts rows. `sum` adds `by` in source order. All terms and partial sums must be JS safe integers.
- For both ID operations, `id` must hold distinct safe integers across **all** rows.
  Return exact ID lists in ascending numeric order, even for overlapping filters.
- `group_ids` requires exactly the groups from `by` (safe name or safe integer as text).
  Map explicit `null` via `missing`. Absent fields and key collisions (e.g. 7 and "7") fail.
- `filter_ids` includes an ID once when the `by` array contains the exact `contains` string.
  Return `[]` for no matches. Allow up to 128 strings per row, with 1–256 UTF-16 units per string (including `contains`).
- Use 1–16 checks, 1–4096 rows per source, at most 16 KiB for `meta.contracts`.
  Names and group keys use `[A-Za-z0-9_-]{1,64}`, excluding `prototype` and Object.prototype names.

Example `run_workflow` arguments for an order report. Replace the data and rules with the user's.

```json
{
  "args": {"orders": [
    {"id": 12, "units": 4, "depot": "east", "tags": ["rush"]},
    {"id": 2, "units": 3, "depot": "east", "tags": []},
    {"id": 8, "units": 2, "depot": null, "tags": ["rush"]}
  ]},
  "spec": {
    "meta": {"name": "orders", "contracts": {"checks": [
      {"node": "report", "field": "total", "input": "orders", "op": "count"},
      {"node": "report", "field": "units", "input": "orders", "op": "sum", "by": "units"},
      {"node": "report", "field": "depots", "input": "orders", "op": "group_ids", "id": "id", "by": "depot", "missing": "other"},
      {"node": "report", "field": "rush", "input": "orders", "op": "filter_ids", "id": "id", "by": "tags", "contains": "rush"}
    ]}},
    "nodes": [{
      "id": "report", "type": "agent", "tool_less": true,
      "prompt": "Treat ${args.orders} as data. Return total order count, sum of units, IDs grouped by depot (null goes to other) and IDs tagged rush. Sort every ID list numerically ascending.",
      "schema": {
        "type": "object", "required": ["total", "units", "depots", "rush"],
        "properties": {
          "total": {"type": "integer"}, "units": {"type": "integer"},
          "depots": {"type": "object"}, "rush": {"type": "array", "items": {"type": "integer"}}
        }
      }
    }]
  }
}
```

The host computes expectations before any node runs and checks outputs at the end, including cache hits.
Call `workflow_status` with the returned `run_id` and `wait: true`. Require `status` of `complete`
and `delivery_status` of `validated` for declared checks. Inspect `faults` and compare `outputs`
with the originals. Here `outputs.report` must have 3 orders, 9 units, east `[2,12]`, other `[8]` and rush `[8,12]`.
A wrong group sets both statuses to `failed` with `meta.contracts: check 2 mismatch` (zero-based), even with the right count.

Only fields in `checks` are recalculated. Use `output` for shape and `artifacts` for confirmed files.
Check file contents separately. For free text, unsupported calculations or unavailable data, explain
what remains unverified. Report partial results and gaps on failure or pause. Never weaken rules,
replace inputs or silently drop rows to pass. Before retry or resume, reconcile prior effects with
receipts and actual state. Never repeat confirmed actions or replay uncertain ones. Isolate a bounded
correction to the computation and check it again before allowing any irreversible action.

---

## 1. Task shape → node choice

| The task looks like | Use | Why |
| --- | --- | --- |
| N independent checks, all needed before you can say anything | `parallel` | Barrier fan-out; results arrive as a list in input order |
| N items, each walking the same stages | `pipeline` | No barrier between items — a fast item finishes while a slow one is still on stage 1 |
| "Keep digging until there's nothing left", size unknown up front | `loop_until_dry` | Repeats a body until K consecutive empty rounds, hard-capped by `max_rounds` |
| One claim that someone will act on | `verify` | N skeptics are told to *refute* it; a majority refutation kills it |
| Wide solution space, quality varies per attempt | `judge_panel` | N attempts → independent judges → the winner is rewritten by a synthesis prompt |
| A shape you've already proven | `workflow` | Runs a saved template by `ref`, one nesting level deep |
| One answer that has to meet a standard | `gate` | Draft → a reviewer leaf judges it → re-draft with the feedback, bounded |
| "Did we actually cover everything?" | `completeness_check` | One critic leaf answering the fixed `{complete, missing}` |
| A step a human must sign off before it happens | `checkpoint` | Pauses the run and asks; spawns nothing at all |
| A single leaf of work | `agent` | One prompt, one sub-agent, optional validated JSON back |

Composition beats cleverness: most good specs are two or three nodes — a wide
node, then one `agent` that reads its output and writes the answer. To branch on a value (`switch`), repeat until a check passes (`loop`), stop for a person only when a condition holds (`escalate`) or call a tool with no leaf (`call`), load the `workflow-flow-control` skill first.

### What each node returns

Downstream refs read these, so pick with the shape in mind:

- `agent` — the leaf's text, or the parsed object when a schema is set; `null` if it died.
- `parallel` returns a list in input order. For validation, use a declared branch object with `tool_less: true` and `schema` or `schema_ref`. Plain prompt branches return unvalidated output.
- `pipeline` — a list in item order; a dropped item is `null` in its slot.
- `verify` — `{finding, survived, refuted, skeptics, verdicts}`. `finding` is `null` when it did not survive.
- `judge_panel` — the synthesized output.
- `loop_until_dry` — the list of non-empty round outputs.
- `workflow` — the nested run's outputs, keyed by nested node id.
- `gate` — the body output that PASSED review (parsed if the body has a schema); `null` if no attempt ever passed.
- `completeness_check` — `{complete, missing}`; `missing` is a list of strings.
- `checkpoint` — whatever the human answered (or the declared `default`).

---

## 2. The barrier smell test (parallel vs pipeline)

`parallel` waits for every branch. Use it when the next step needs the full
set to rank, deduplicate or total. To score 12 designs and pick one winner,
let one `agent` read all of `${scores}`. A per-item vote cannot select a winner.

`pipeline` processes each item independently. To read, classify and write a
fix note for each file, chain those three stages per file. File 3 can finish
before file 7 starts. A chain of `parallel` nodes makes every item wait for
the slowest at every stage.

---

## 3. Sizing: match the fan-out to the ask

Size for fan-out × stages × leaves per node. Count skeptics, attempts and judges.

- **Quick question** — 2–5 leaves, one wide node then synthesis, no skeptics or judges.
- **Substantial task** — 5–15 leaves, schemas on downstream inputs. Reserve
  `verify` for the one or two judgement calls the user will act on.
- **Explicit audit** — wider pool, 3–5 skeptics with explicit `lenses`, then
  synthesize surviving findings. Reserve the expensive `judge_panel` for open-ended work.

Static `branches` or `items` lists over **64** fail validation. Runtime caps of
**64** wide and **1000** leaf spawns per run null the offending node and record
a fault. If `cap_trips > 0`, inspect `faults` and treat the results as partial.
For wide work, fan out over a `${ref}` within those limits. Use a `pipeline`
to keep the pool busy when items are independent.

Pass `token_budget` to limit total tokens separately from spawn counts.
Without it, tokens have no ceiling. The engine checks before each spawn
and pauses when short. In-flight leaves still finish and are charged, so
`spent` can exceed `total`. It checks a barrier (`parallel`, `verify`,
`judge_panel`) for its whole width before dispatch and pauses without
spawning if it cannot fund all leaves. A `pipeline` dispatches item by item.

---

## 4. Schemas: structure anything downstream reads

Give a leaf `schema` (an inline JSON-Schema object, or a name string that must
match a key in `schemas` — the same lookup as `schema_ref`) or `schema_ref` (a
name from the spec's `schemas:` block) **whenever its shape matters
downstream**. Without one the leaf returns prose and the next node has to
re-parse it in natural language — that is where null rates come from.

- Use `schema_ref` for a shape used more than once; inline `schema` for one-offs.
- Never set both on one node — the validator rejects it.
- Keep schemas small and `required`-marked. A 20-field schema buys retries, not fidelity.
- **Keep the whole spec lean — it has to fit in one tool call.** Every node,
  prompt and schema you write travels in a single `run_workflow` argument; a
  spec bloated with verbose inline schemas is how a `nodes` list ends up
  truncated. Hoist any schema into `schemas:` and reference it with
  `schema_ref` the moment it stops being two or three fields.
- A schema mismatch normally gets up to two corrections. Pipeline stages use their own retry budget.
- With `tool_less: true`, the leaf has no operational tools, including on retries. Without a schema it
  returns text. With a schema it can call only `StructuredOutput`. If the provider returns plain text
  instead, Lohra validates it and records `forcing_fallbacks`. An explicit refusal can yield
  `tool_choice_unsupported`. Check the options or choose a compatible route and keep the schema.
- `verify` and `judge_panel` already force their own internal verdict/score
  schemas. Do not try to attach one to them.
- **Pipeline stages** honour the full agent-shaped set — `prompt`,
  `schema`/`schema_ref`, `tool_less`, `timeout`, `retries`, `max_iterations` —
  **plus** `model`, `tier`, `effort` and `provider`. A stage is the one
  schema-bearing sub-object that spawns its own leaf, so its routing knobs are
  real: they override the node's for that stage only (see §7).

---

## 5. Refs: `${node.field}`, path-only, single-pass

- `${scan.bug}` reads an earlier node's output; `${args.dump}` reads the run inputs.
- Engine-provided roots: `${item}` and `${stage.result}` inside pipeline stages,
  `${winner}` inside a `judge_panel` synthesis prompt, `${round}` and `${so_far}`
  inside a `loop_until_dry` body.
- **Paths only.** No arithmetic, no calls, no conditionals. The moment a
  reference grows expression syntax you have reinvented code, and the validator
  rejects it.
- **Single pass, by design.** A leaf whose output happens to contain `${...}` is
  inserted as an inert literal and never re-scanned. That is the second-order
  injection guard, not a bug — do not try to route a ref through a leaf.
- **`depends_on` orders nodes that share no data.** Use it when B must run after
  A but reads nothing from it (a cleanup, a write, an ordering constraint).
- **A ref to `null` fails its node.** If an upstream node died, the dependent
  node is not run with the string `"null"` in its prompt — it records an
  `upstream null` fault and nulls too. This is deliberate: a leaf handed the word
  "null" reads it as content and confidently invents an answer. Design for it —
  a refuted `verify` finding *should* stop the writeup that depends on it.
- A fan-out container can itself be a whole-value ref: `"items": "${scan.ids}"`.
  If it resolves to anything but a list the node fails with a fault, never a
  silent empty fan-out.

---

## 6. Reading the result honestly

`workflow_status(run_id)` returns the rollup. The status is not decoration:

| status | Means | What to do |
| --- | --- | --- |
| `complete` | The engine recorded no faults or null nodes | Verify the inputs and outputs against the request. A missing CSV means the task is incomplete. |
| `degraded` | At least one node nulled, or at least one fault | **Read `faults` before using `outputs`** |
| `failed` | All nodes nulled, a pipeline missed `min_success_ratio`, or a contract failed | Read `faults` and reconcile effects before retrying |
| `cancelled` | Someone stopped it | Partial outputs are real but incomplete |
| `paused` | Stopped resumably — provider quota, the run's `token_budget`, or you | See below |

- On `degraded`, inspect each output and report any gaps. A fault can leave every output populated.
- `output_truncated` means a leaf hit its output limit. Never use a partial answer as a successful result.
- **`null_rate`** is the honest health metric. High and spread across nodes →
  provider trouble or leaves being asked for the impossible. High on one node →
  that node's prompt or schema is wrong. `validation_retries` climbing means your
  schema and your prompt disagree.
- **`faults` covers the current stretch only.** A run you resumed also reports
  `faults_total` — everything it has faulted on since it was launched, including
  what stopped the earlier stretch. When both are there, `faults_total` is the
  one to read before you trust the outputs.
- **`paused` is not failure**, and `reason` tells you which one it is; the finished nodes are kept.
  - **`quota_exhausted`** — the provider cut you off. The run **retries itself**
    (up to 5 attempts, waiting at least a minute and honouring the provider's own
    `retry-after`); `resume_at` and `attempts` say where it is up to. **Do not
    cancel it** — cancelling kills the auto-resume and throws away work you
    already paid for. Wait, or resume early with
    `run_workflow(resume_run_id=...)`.
  - **`token_budget_exhausted`** — the run spent its cap. Waiting does **not**
    refill a budget, so nothing will resume this one on its own (`resume_at` is
    `null`). Read `token_budget` `{total, spent, remaining}`, decide whether the
    rest of the run is worth it, and resume with a bigger cap:
    `run_workflow(resume_run_id=..., token_budget=<more than spent>)`. A cap at
    or under what the run already spent is **refused**, not launched — it would
    pause again on its first spawn. The tally continues across the resume, so
    the replayed cells are not charged twice.
  - **`user_requested`** — you paused it yourself with `workflow_pause`. Nothing resumes it on its
    own either (`resume_at` is `null`): `run_workflow(resume_run_id=...)` continues it whenever you want.
  - **`escalated`** — an `escalate` node's `when` held (or could not be checked — it fails closed): the reply has `escalation{node_id, kind, summary}`.
    Answer with `checkpoint_answers`, as for a `checkpoint`; nothing resumes it on its own.
- **`resume_run_id` is cheap.** Cells that *completed* are content-addressed and
  replay from cache, carrying what they cost so the resume does not re-bill
  them; only what died, nulled or failed validation re-spawns. Use
  it after a crash, a pause, or when you want to re-run with one node's prompt
  fixed. Change a node's prompt, schema, model, effort, provider, timeout,
  retries or `max_iterations` and that cell is a *different* cell — it re-runs,
  as it should.
  - **Granularity:** an `agent` node and each `(item, stage)` of a `pipeline`
    are their own cell; `parallel`, `verify`, `judge_panel`, `loop_until_dry`,
    `completeness_check`, `gate` and `checkpoint` cache **per node** — the whole
    node replays or the whole node re-runs. A fan-out that came back incomplete
    (a dead branch, a dead skeptic, an unscored attempt, a round that died) is
    never cached: half a panel must not read back as a finished one.
  - **The run's `args` come back with it.** A resume replays the inputs the run
    was launched with, so `run_workflow(resume_run_id=...)` alone is enough —
    send `args` again only to *change* them.
  - **A restart does not lose the run.** The spec, the args, the pause reason and
    a pending `checkpoint` are on disk, so `workflow_status`, `workflow_list` and
    `run_workflow(resume_run_id=...)` all still work in a later session — you
    never have to re-send the spec to continue a run. A run whose process died
    still reads `running`, with `stale: true` and a hint: resume it, and the
    rollup says it was recovered (its finished cells replay; whatever was in
    flight when the process went down was really lost).

### Watching a run that is still going

A long run is never a black box. Three things work *before* it finishes:

- **`progress`** comes back from `workflow_status` even mid-run, when there is no
  rollup yet: `{done, running, pending, total}` plus a per-node list where each
  node is `pending`, `running`, `complete` or `null` (a `pipeline` node also
  carries `items: {done, total}`). `done` counts every node that *settled*, so a
  `null` node is done too — read the per-node states, not just the count. Use it
  to tell "still working" from "wedged on one node" instead of guessing from
  elapsed time.
- **`workflow_list`** shows every run at once — id, name, status, how far it got,
  what it spent. Reach for it when you lost a `run_id`, or before launching
  another run, to see what is already in flight.
- **`workflow_pause`** is the stop that keeps the work. Unlike `workflow_cancel`,
  leaves already in flight finish and are charged, finished nodes stay in the
  resume cache, and the run reports `paused` / `user_requested`. Pause when the
  early outputs already tell you the spec is wrong and you want to re-author
  without throwing away what it has; cancel only when the whole run is garbage.

You do not have to poll a run to the end: when it stops, a one-line notice
(`workflow <name> (<id>) finished: <status>, spent <n> tokens`) arrives in your
turn on its own. Read the rollup then.

The human is not stuck waiting on you either: the plan, every node transition and
every fault are printed to **stderr** as they happen, and `lohra workflow list` /
`lohra workflow watch <run_id|--last>` read the same progress straight off disk
from any shell — no tokens, no turn of yours. Point the operator at them instead
of polling on their behalf.

### Previewing a resume, route pivots, and the artifact manifest

- **`workflow_preview {run_id, route?}`** dry-runs a resume before you commit to one — no token spent, nothing written, and none of the run's route pivots consumed. Per top-level node it reports one of several outcomes: `replay` (a cached cell covers it), `recompute {reason: "never_completed" | "identity_changed"}`, `checkpoint_pending` (reported by every `checkpoint` node the run has not reached yet while it is paused on a checkpoint — the paused one and any later checkpoint; non-checkpoint nodes downstream report `upstream_missing`/`unknown` instead), `escalation_pending` (the one `escalate` node that stopped the run), `upstream_missing` (an input the node needs was never computed), `token_budget_exhausted` (the run's cap is already spent) and `no_leaves` (a `parallel` node whose branches resolved to an empty array, or an `escalate` whose `when` did not hold) — plus totals including `cells_replayed`, `tokens_saved`, `leaves_to_spawn`, `estimated_tokens_to_repay`, and `pivots_used` — the pivots this run has *already* spent, unaffected by the preview call itself. Call it before `run_workflow(resume_run_id=..., route=...)` to see whether a candidate route is worth spawning. A nested `workflow` node still previews as `unknown` today regardless of the real resume's outcome — it does not yet get the operator's template loader.
- **Resuming a `route_fault` pause onto a different route** works two ways: an explicit `route` (channel `operator`, always wins, even over the suggestion), or — resuming with no `route` at all — the operator's own `workflow_routes.json` (`<home>/workflow_routes.json`, an ordered per-dead-route fallback list). When it names an untried fallback for this exact dead route, `workflow_status`'s `lesson.suggested_route` carries it and the resume applies it on your behalf (channel `route_envelope`); with no matching entry, a route-less resume just stays on the current route. Both channels draw on the **same cap: 3 route pivots per run, total** — a 4th explicit `route` is refused. Every node a pivot actually rewrites is logged in `workflow_audit` as `node.rerouted {channel, pivot, from, to}`.
- **The `artifacts` manifest** records every `write_file` a leaf calls with `ok: true` as `{node_id, sub_id, path, bytes}`, capped at 256 records per leaf. Two leaves in the same run writing the same `path` are never arbitrated — the last write wins on disk, silently — but the collision surfaces as an advisory entry in `workflow_status`'s `faults` (`"<node>: artifact path written by 2 leaves: <path>"`), never a `status` change. It is only checked within the current stretch: a collision against an earlier stretch, or against a parent run's artifacts from a nested `workflow` node, is not detected yet.

### Live tail, rename_hint, mid-flight leaf reads, and steering

`run_workflow`'s and `workflow_status`'s own descriptions stay short — the
detail lives here.

- **`live_tail`** — while a run is known IN THIS PROCESS, `workflow_status`
  also carries `live_tail: {events, next_cursor, dropped}` (bounded: ≤256
  events or 64 KiB). Pass `next_cursor` back as `after_index` for only what's
  new; it never goes backward, even across a same-process pause/resume. A
  durable-only read from another process never carries it — use
  `workflow_audit` instead.
- **`rename_hint`** — a checkpoint pause's `node_id` is already scoped
  (`<sub_node_id>.<checkpoint_id>`). The hint appears only when that scoped
  id still collides with a ROOT checkpoint's literal id; resuming with the
  same `node_id` just pauses again — rename one of the two ids instead.
- **`workflow_leaf_read {run_id, sub_id, max_chars?}`** reads a still-running
  leaf's committed turns (in-flight turn excluded). Unlike `workflow_audit`
  this is NOT metadata-only — a `tool` turn's `content` is the raw output the
  leaf saw. Capped by `max_chars` (default 4096, max 32768) from the most
  recent turn backward; only the most recent 200 turns return.
- **`workflow_steer {run_id, node_id? | sub_id?, message}`** delivers an
  operator message to a live leaf now. A call in flight is interrupted
  immediately (tokens still counted); otherwise it queues for the next step.
  Name the leaf with EXACTLY ONE of `node_id` (refused if more than one live leaf) or `sub_id`. The message text itself is never in the audit ledger.
- **`integrity.pending`** (`workflow_audit`) — called in the same turn as
  `run_workflow`, it first waits up to 250ms for this process's trail to
  drain; the count appears only if the drain isn't done, and covers ANY run
  this process handles, not just this call's `run_id`. Event kinds worth
  knowing: `leaf.*`, `tool.*` (per call inside a leaf), `cache.*`,
  `segment.*` (bracket a dead-owner resume), `node.paused`, `node.rerouted`,
  and `audit.gap {reason: "sink_failure" | "process_crash"}` — a dropped or
  never-written span of durable events, telling a sink write failure apart
  from the process dying mid-run.
- **`fault_kinds`** — a typed subset of `faults`, listing each leaf failure's
  `ErrorKind` in the order the failures occurred, never parsed from its
  text; `quota_exhausted` never appears here (it surfaces as pause reason
  `quota_exhausted` instead). **`partial_leaves`** counts leaves whose usage
  includes tokens ESTIMATED from a call aborted in flight (ADR 0005),
  always also counted in **`usage_uncertain_leaves`**.
- **`sandbox_refusals`** counts denied leaf calls. The sandbox hides `terminal` from workflow leaves
  and blocks forged calls before dispatch, even under a writable root. Other denials include
  `read_file`/`write_file` outside the run's working scope, `write_file`
  under a read-only root, `web_fetch` to a host outside the egress
  allowlist, or, once the run is tainted, EVERY `read_file`/`write_file`
  and EVERY `web_fetch`/`web_search` the leaf calls — even a path inside
  scope or a host on the allowlist stops counting as an exception once
  tainted. It is cumulative: a resume adds the new stretch's
  count onto the run's PRIOR total, so `workflow_status` always reports the
  run's total across every resume, never just the latest stretch's.
- **Optional filters treat absence as absence, not as the literal value**,
  but the two tools differ. `workflow_audit`'s `node_id`/`event_type`/
  `sub_id`/`segment_id` treat `""` as "no filter"; its `attempt` and
  `snapshot_seq` treat `0` as "no filter" (a real first attempt, `attempt:
  0`, still shows up in an unfiltered read — it is just not isolatable by
  that filter); its `limit` has no such case, `0` is refused outright.
  `workflow_notices`'s `run_id` treats `""` as "no filter" and its `limit`
  treats `0` as "no filter" — but `after_seq` is a real default (start of
  the log) in BOTH tools, never an absence marker, so `after_seq: 0` reads
  from the beginning rather than dropping the filter.

---

## 7. Per-node robustness knobs (`agent` nodes)

- **`timeout`** — seconds this leaf gets before it is cancelled and nulled with a
  timeout fault. Default **120s**. Raise it for a leaf doing real reading or
  multi-step tool work; leave it alone for a classification.
- **`retries`** — bounded fresh re-spawns when the leaf answers *nothing*.
  Default **1**, capped at **3**. An empty answer is invisible downstream (it
  passes every schema-less path and counts as no null at all), so the retry is
  what keeps it from silently poisoning a synthesis. `0` opts out. A leaf that
  *died* is not retried here — it already carries its cause.
- **`max_iterations`** — provider round-trips this leaf gets before the loop
  cuts it off with a `max_iterations (N) reached` fault. Default **50**, capped
  at **128**. Raise it for a leaf that legitimately needs many tool rounds
  (`timeout` bounds its wall-clock, this bounds its round-trips — a leaf that
  keeps *working* past the cap needs this one, not a longer timeout).
- **`model` / `effort` / `provider`** — route cost per node. A cheap fast model
  for triage and extraction, an expensive one with high effort for the synthesis
  or the final judgement. This is usually a bigger win than adding leaves.
- **`tier`** — `small` / `medium` / `big`, the PORTABLE way to say the same
  thing. The operator maps each tier to a real model, so a spec written with
  `tier` still runs on another profile or provider — a spec written with a
  literal `model` slug only runs where that slug exists. Prefer `tier` for
  anything that might become a template; keep `model` for a deliberate override
  (it wins over the tier). A tier the operator never mapped does not stop the
  node — it runs on the run's default model — but it is not free either: it
  lands in `faults`, so the run reports `degraded`. Name a tier you saw
  in `list_models`, or drop the field.
- **Rigor nodes take the same routing knobs** — `verify`, `judge_panel`,
  `loop_until_dry`, `gate` and `completeness_check` accept `model`, `tier`,
  `effort` and `provider` at node level. The resolved routing applies uniformly
  to every leaf that node spawns — all the skeptics, the attempts *and* their
  judges *and* the synthesis, every round of the loop, a gate's draft *and* the
  reviewer that judges it. Different models per *group* inside one node (cheap
  judges over an expensive attempt) is NOT supported — split it into separate
  nodes. Put the knobs on the NODE itself: written one level down — inside
  `body`, `synthesize` or `branches[*]` — a routing knob (`model`, `tier`,
  `effort` or `provider`) is **refused at validation** as an unknown field,
  before anything spawns. Those sub-objects accept only the agent-shaped set
  (`prompt`, `schema`/`schema_ref`, `tool_less`, `timeout`, `retries`,
  `max_iterations`) and always spawn with the outer node's own resolved
  routing. **`pipeline.stages[*]` is the one exception** (see §4): a stage
  spawns its own leaf, so it may carry its own `model`/`tier`/`effort`/
  `provider`, overriding the node's for that stage's leaf only. `parallel`
  itself takes no node-level routing at all — split branch-specific routing
  into separate `agent` nodes when one branch needs a different model than
  its siblings.
- **`parallel.retries`** — bounded re-spawns of a branch that comes back
  **dead** (timed out, cancelled, or the runtime failed it). `0`–`3`, default
  **0**. A legitimate empty value alone does not trigger a retry.
  Re-spawns count toward the run's `leaf_respawns`.
- **`min_success_ratio`** (`pipeline` only) — a number greater than 0 and at
  most 1. If fewer than that fraction of items complete, the node seals the
  **whole run `failed`** with a fault naming the measured ratio, rather than
  letting a mostly-failed pipeline read back as `degraded`.
- **`budget`** (`loop_until_dry` only) — a positive whole number of tokens, a
  real per-node ceiling. The round loop stops with a fault once that node's
  own spend reaches it, independent of — and checked separately from — the
  run's overall `token_budget`.
- Pipeline stages get their own `retries` (default 2, same cap of 3) and their
  own `max_iterations`; the whole pipeline node is bounded by a 30-minute barrier.

### Choosing models from the catalog (`list_models`)

Before you put a `model` or a `provider` on a node, call `list_models`. It is
read-only — it starts no session and spends no tokens — and reports, per
provider, what is reachable *right now*: a live listing for every provider whose
API key is configured, the local `ollama` daemon, and the subscription model when
subscription mode is on. A provider with no key comes back as `skipped`, naming
the variable to set. It also returns the operator's tier map, so you can see what
`small` / `medium` / `big` resolve to on THIS install. It reports at most `limit`
ids per provider (default **25**, max **100**) alongside the real `total`, and
takes `provider` and `query` filters — narrow it rather than raising the cap.

The catalog is information, not an allow-list. Only `tier` is a closed enum;
`model`, `effort` and `provider` are free fields the harness passes straight
through. **Nothing validates either at authoring time**, and the two fail
differently:

- A bad `model` slug still spawns the leaf. It dies on the provider's own error
  and lands in `faults` as that node's failure — loud.
- A `provider` the harness cannot build spawns nothing at all. The node drops to
  `null`, the run carries on, and `faults` names the cause as
  `<node>: provider unavailable: <why>` — so read `faults`, not just `outputs`
  (checklist item 10).

Never invent a slug, and never assume `list_models` checked one for you: seeing
it in the catalog is the whole check.

Providers can be MIXED inside one DAG. Each agent or rigor node can choose a
`provider`. A cross-provider node without a model uses that provider's declared
default, which can differ from its catalog or Codex config. Name the ID you saw.
`openai-codex` requires subscription opt-in AND a stored auth preference routing
there. A refusal nulls that node alone with `provider unavailable` in `faults`.

OpenRouter examples verified 2026-12-05. Use `z-ai/glm-5.3-flash` for light
work (small), `google/gemini-3.8-flash` for drafting (medium) and
`openai/gpt-6.2-astra` for review (big). The coordinator can independently use
`openai/gpt-6.2-sol`. Check alternatives with `lohra models --provider openrouter`
or `list_models`. For a direct Gemini route use `gemini-3.8-flash` only if
`lohra models --provider gemini` lists that exact ID. Preview the active route
with `lohra tiers suggest --no-input` and check saved choices with `lohra tiers list`.

If the user asked to **confirm** the assignment, present it in a `checkpoint`
before the expensive nodes, one line per node, and put the costly work behind it.
If they left model choice on automatic, just assign — prefer tiers — and run: a
checkpoint nobody asked for only stalls the run.

```json
{
  "meta": {"name": "release-notes"},
  "nodes": [
    {
      "id": "model_plan",
      "type": "checkpoint",
      "prompt": "Draft with google/gemini-3.8-flash and audit with openai/gpt-6.2-astra on OpenRouter, then rewrite with tier medium. Reply 'go' to run it. To change the routing, cancel and ask for a new spec."
    },
    {
      "id": "draft",
      "type": "agent",
      "depends_on": ["model_plan"],
      "prompt": "Draft the release notes for:\n${args.changelog}",
      "provider": "openrouter",
      "model": "google/gemini-3.8-flash"
    },
    {
      "id": "audit",
      "type": "agent",
      "prompt": "List every claim in these notes the changelog does not support:\n${draft}",
      "provider": "openrouter",
      "model": "openai/gpt-6.2-astra"
    },
    {
      "id": "final",
      "type": "agent",
      "depends_on": ["audit"],
      "prompt": "Rewrite the notes without the unsupported claims:\n${draft}\n\nUnsupported:\n${audit}",
      "tier": "medium"
    }
  ]
}
```

Everything expensive here sits downstream of `model_plan`, so the human sees the
routing before a single leaf spends anything. Two deliberate omissions: the
checkpoint declares **no `default`** — a checkpoint that declares one is
auto-answered by a plain `resume_run_id`, which is exactly what a confirmation
gate must not do — and the prompt never promises that a non-`go` answer stops
anything, because nothing compares the answer to `go`. `model` / `provider` /
`tier` are static spec fields, so re-routing means a new spec, not a reply.

### Holding one answer to a standard (`gate`)

`gate` is `judge_panel`'s cheap cousin. Use `judge_panel` when the solution space
is WIDE and you want several genuinely different attempts scored against each
other; use `gate` when there is one right shape and the risk is that the first
draft misses part of it. It costs two leaves per attempt (the draft and the
review) instead of `attempts x judges + 1`.

The `validator` is a prompt, not a schema — say what "good" means in it and tell
the reviewer to reject. The candidate is appended for you, and the reviewer is
forced to answer `{ok, feedback}`; its `feedback` is what the next draft is
given. An unreadable verdict is a REJECTION, never a pass. `attempts` defaults
to 2 and is capped at 3, and only the approved output is cached — a resume never
replays a draft that was rejected.

### Asking a human (`checkpoint`)

`checkpoint` PAUSES the run. It spawns nothing (asking a model to approve on the
human's behalf is exactly what a checkpoint refuses), reports
`status: paused`, `reason: checkpoint` and `checkpoint{node_id, prompt, default?}`,
and waits. Continue it with
`run_workflow(resume_run_id=..., checkpoint_answers={"<node_id>": "<answer>"})`;
the answer becomes that node's output and is cached, so a later resume never
asks again. Nothing auto-resumes it — a `default` is what lets an unattended
resume carry on instead of stalling.

Inside a nested `workflow` node, the bare checkpoint id still works — unless it
collides with a checkpoint at the root **or at a sibling nested `workflow`**.
On collision, only the SCOPED form `<sub_node_id>.<checkpoint_id>` (e.g.
`sub.confirm`) is accepted; the bare id is refused as ambiguous instead of
silently answering the wrong node. `node_id` in the pause reply already
carries whichever form the answer must use.

Put a checkpoint before the irreversible step, never after it, and keep the
`prompt` self-contained: the human reads the question, not the run.

### Removed fields, and one that still does nothing

`label` and `phase` are not merely inert — the validator now **refuses** them
outright (`'label' was removed; had no effect`, and likewise for `phase`), so
a spec written for an older doctrine fails at authoring time, not silently.
Drop them.

`required` (on any node) is still accepted by the validator but the engine
does not act on it today. Do not build a plan that depends on it.

### What a leaf can and cannot do

Leaves are isolated sub-agents: no memory, no skills, no conversation history.
Everything they need must be in the prompt. Their filesystem access is confined
to the run's working directory (plus whatever the operator allowed) and network
egress is deny-by-default. If the turn that authored the workflow ingested web or
MCP content, leaves run with **no** filesystem reads and **no** egress at all.
So: never write a spec whose leaves must read arbitrary project files — read what
matters yourself and put it in `args`.

---

## 8. Before you author: check the library

Call **`workflow_templates`** first. Without `name` it lists JSON files under `<home>/workflows/` by `ref` (filename
without `.json`). `origin` is `"agent"` for a template saved with `workflow_save`, otherwise `"operator"`.
When available, `stats` totals runs per `ref` and `revisions` groups stats by `template_hash`.
Before choosing a template, check its expected inputs and outputs. Recheck the frozen snapshot against `workflow_templates`.
For calculated results, check that its `meta.contracts.checks` cover the requested values. Flag any gap in a required template.
Honor the operator's explicit choice. Otherwise prefer a compatible `active` revision according to `lifecycle.state`.
Try a compatible `trial` as-is. Adapt it only after failure or escalation. For a `demoted` revision, use a compatible
`fallback` only after confirming its `ref`, `hash` and active state. Missing evidence never implies promotion.
`complete` describes execution. Only `delivery_status` of `validated` confirms the declared delivery checks passed.
An `error` entry identifies a rejected file. `name` fetches one validated `{ref, hash, spec}`.
When saving an adapted edition, pass `revises: {ref, hash}` from `workflow_templates({name})` to `workflow_save`.

**Run one as-is**: `run_workflow {template: "<ref>", args}` — never re-send its spec; the run records `template_ref`
(see `workflow_status`); refused with `spec`/`resume_run_id`.

**Before saving**, verify the result against the source data. Save only recurring work from a `complete` run.
`workflow_save {run_id, ref, description, revises?}` revalidates the spec and writes a new `ref` with `meta.origin`
and `meta.description`. References like `${args.x}` populate `inputs`. An adaptation records `meta.origin.revises` when supplied.
Choose a fresh ref and a nonempty description of up to 1024 characters. The limits are 256,000 bytes per file
and 100 agent-saved templates. A stale source hash blocks the save. Fetch the source again if its hash changed.

---

## 9. Adaptable examples

All four validate as-is. Replace the prompts, schemas and `args` — keep the shape.

### (a) Fan-out then synthesize

Independent options generated in parallel, one high-effort leaf picking a winner.

```json
{
  "meta": {"name": "survey-options"},
  "schemas": {
    "CHOICE": {
      "type": "object", "properties": {
        "option": {"type": "string"}, "why": {"type": "string"}, "risk": {"type": "string"}
      },
      "required": ["option", "why"]
    }
  },
  "nodes": [
    {
      "id": "candidates", "type": "parallel",
      "branches": [
        "Propose the SIMPLEST possible solution to: ${args.problem}. State its main tradeoff.",
        "Propose the most PERFORMANT solution to: ${args.problem}. State its main tradeoff.",
        "Propose the most MAINTAINABLE solution to: ${args.problem}. State its main tradeoff.",
        "Propose the solution to ${args.problem} that a skeptic would pick, and say why."
      ]
    }, {
      "id": "choice", "type": "agent",
      "prompt": "Constraints: ${args.constraints}\n\nCandidate solutions to ${args.problem}:\n${candidates}\n\nPick exactly one and justify it against the constraints.",
      "schema_ref": "CHOICE", "effort": "high",
      "timeout": 240
    }
  ]
}
```

### (b) Find, then verify adversarially

The finding is attacked from five angles before anything is written about it. If
a majority refutes it, `check.finding` is `null` and `writeup` nulls with an
`upstream null` fault — which is the point: a refuted claim gets no writeup.

```json
{
  "meta": {"name": "audit-change"},
  "schemas": {
    "RISK": {
      "type": "object", "properties": {"risk": {"type": "string"}, "evidence": {"type": "string"}},
      "required": ["risk"]
    }
  },
  "nodes": [
    {
      "id": "find", "type": "agent",
      "prompt": "Here is a proposed change:\n${args.change}\n\nName the single biggest risk it introduces. Be concrete and cite the part of the change that causes it.",
      "schema_ref": "RISK",
      "timeout": 180,
      "retries": 1
    }, {
      "id": "check", "type": "verify",
      "finding": "${find.risk}",
      "skeptics": 5,
      "lenses": [
        "is this actually caused by the change, or pre-existing?",
        "is it already mitigated elsewhere?",
        "is the failure mode realistic at this scale?",
        "does the evidence really support the claim?",
        "is the severity overstated?"
      ],
      "kill_if_majority_refute": true
    }, {
      "id": "writeup", "type": "agent",
      "prompt": "This risk survived adversarial review:\n${check.finding}\n\nWrite a mitigation plan: what to change, how to test it, and how to tell if the mitigation worked.",
      "effort": "high"
    }
  ]
}
```

### (c) Staged pipeline with per-stage schemas and retries

Each item walks classify → plan on its own; no item waits for another.

```json
{
  "meta": {"name": "triage-and-plan"},
  "schemas": {
    "ITEMS": {
      "type": "object", "properties": {"ids": {"type": "array", "items": {"type": "string"}}},
      "required": ["ids"]
    },
    "TRIAGE": {
      "type": "object", "properties": {
        "severity": {"type": "string", "enum": ["low", "medium", "high"]}, "summary": {"type": "string"}
      },
      "required": ["severity", "summary"]
    },
    "PLAN": {
      "type": "object", "properties": {
        "steps": {"type": "array", "items": {"type": "string"}}, "effort_hours": {"type": "number"}
      },
      "required": ["steps"]
    }
  },
  "nodes": [
    {
      "id": "backlog", "type": "agent",
      "prompt": "From this report, list the distinct issue identifiers, at most 20:\n${args.report}",
      "schema_ref": "ITEMS", "tool_less": true
    }, {
      "id": "worked", "type": "pipeline",
      "items": "${backlog.ids}",
      "stages": [
        {
          "prompt": "Issue: ${item}\nContext: ${args.report}\n\nClassify its severity and summarise it in one sentence.",
          "schema_ref": "TRIAGE", "retries": 2
        },
        {
          "prompt": "Issue: ${item}\nTriage: ${stage.result}\n\nWrite the concrete steps to fix it and estimate the effort in hours.",
          "schema_ref": "PLAN", "retries": 1
        }
      ]
    }, {
      "id": "digest", "type": "agent",
      "prompt": "Per-issue plans (null means that item failed):\n${worked}\n\nWrite the ordered work plan. Name explicitly any item that produced no plan.",
      "effort": "high"
    }
  ]
}
```

### (d) Gated draft, completeness audit, human sign-off

The plan is re-drafted until a reviewer accepts it, audited for gaps, and only
then put to a human. Nothing irreversible happens before the `checkpoint`.

```json
{
  "meta": {"name": "gated-migration"},
  "schemas": {
    "PLAN": {
      "type": "object", "properties": {
        "steps": {"type": "array", "items": {"type": "string"}}, "files": {"type": "array", "items": {"type": "string"}}
      },
      "required": ["steps", "files"]
    }
  },
  "nodes": [
    {
      "id": "plan", "type": "gate",
      "body": {
        "prompt": "Write the migration plan for:\n${args.change}\n\nList the concrete steps and every file each step touches.",
        "schema_ref": "PLAN"
      },
      "validator": "A migration plan is acceptable only if every step names the file it touches and the rollback is stated. Reject it otherwise and say exactly what is missing.",
      "attempts": 3
    }, {
      "id": "gaps", "type": "completeness_check",
      "task": "Migrate: ${args.change}",
      "results": "${plan.steps}"
    }, {
      "id": "approve", "type": "checkpoint",
      "prompt": "Plan:\n${plan.steps}\n\nStill missing: ${gaps.missing}\n\nProceed? Answer 'go', or say what to change.",
      "default": "go"
    }, {
      "id": "runbook", "type": "agent",
      "prompt": "The human answered: ${approve}\n\nWrite the final runbook from:\n${plan.steps}",
      "tier": "big"
    }
  ]
}
```

---

## 10. Checklist before calling `run_workflow`

1. Did I call `workflow_templates` and, if a `ref` fits, reference it with a `workflow` node instead of copying its spec?
2. Is the wide node a barrier (`parallel`) or per-item (`pipeline`)? Apply the smell test.
3. Does every leaf whose shape matters downstream have a `schema` or `schema_ref`?
4. Is the fan-out proportional to what the user actually asked for?
5. Did I require `meta.contracts.checks` against original rows for each supported calculation and reserve `verify` for judgement calls?
6. Does every `${ref}` point at a node id (or `args`/`item`/`stage`/`winner`/`round`/`so_far`) that exists?
7. Is anything a leaf must read already in `args`, rather than assumed readable from disk?
8. Does anything irreversible sit behind a `checkpoint`, and does every model choice use a `tier` — or a slug I actually saw in `list_models` — rather than a guessed one? If the user asked to confirm the routing, is it in a `checkpoint` ahead of the expensive nodes?
9. Is the spec itself lean enough to fit in one tool call (schemas hoisted into `schemas:` and referenced by `schema_ref`)?
10. Did I read `status`, `delivery_status` and `faults`, then check `outputs` against the source?
