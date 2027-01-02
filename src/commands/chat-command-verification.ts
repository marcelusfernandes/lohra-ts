import { realpathSync, statSync, type BigIntStats } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import type { AuxEnvelopeExtra } from "../conversation/envelope.js";
import {
  parseJsonPreservingNumbers,
  stringifyJsonPreservingNumbers,
} from "../serialization/json-numbers.js";
import { parseToolArguments } from "../tools/arguments.js";
import { toolError } from "../tools/envelope.js";
import { checkedDestination, type CheckedDestination } from "../tools/filesystem.js";
import type { ToolArguments } from "../tools/types.js";
import type { ToolCall } from "../transports/index.js";
import {
  captureFile,
  digest,
  maxBytes,
  readBoundedFile,
  type FileReceipt,
} from "./chat-recovery-file.js";
import {
  checkedShellSyntax,
  correctionEffects,
  type ChatCorrection,
} from "./chat-verification-correction.js";
import type { CorrectionFact } from "../conversation/correction.js";

// These can leave children working between two batches. A result from the
// launching tool alone would not prove that its descendants have settled.
const background = new Set(["spawn_session", "steer_session", "run_workflow", "workflow_steer"]);

const failureReceipt = '{"lohra_test":"functional_failure","version":1}';

function testOutcome(result: string, allowFailureReceipt = false) {
  let value: Record<string, unknown> | null;
  try {
    value = JSON.parse(result) as Record<string, unknown> | null;
  } catch {
    return "unknown";
  }
  if (value?.refusal === "final" && value.ok === false) return "refused";
  if (
    value?.ok !== true ||
    typeof value.stdout !== "string" ||
    typeof value.stderr !== "string" ||
    Object.keys(value).length !== 4
  )
    return "unknown";
  if (value.exit_code === 0) return "passed";
  if (
    allowFailureReceipt &&
    value.exit_code === 1 &&
    value.stderr === "" &&
    (value.stdout === failureReceipt || value.stdout === failureReceipt + "\n")
  )
    return "failed";
  return "unknown";
}

function paths(value: unknown): readonly string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > 32 ||
    value.some((entry) => typeof entry !== "string" || /\p{Cs}/u.test(entry))
  )
    throw new Error("CHAT_VERIFY_PATHS");
  return value as string[];
}

const inode = (stat: BigIntStats) => String(stat.dev) + ":" + String(stat.ino);

function directory(path: string): string {
  const stat = statSync(path, { bigint: true });
  if (!stat.isDirectory()) throw new Error("CHAT_VERIFY_DIRECTORY");
  return inode(stat) + ":" + realpathSync.native(path);
}

function same(files: readonly FileReceipt[], current: readonly FileReceipt[]): boolean {
  return files.every(
    (file, i) => file.identity === current[i]?.identity && file.digest === current[i].digest,
  );
}

const editHistoryLimit = 64;
const version = (digests: readonly string[]) => digest(JSON.stringify(digests));

type Edit = Readonly<{
  args: ToolArguments;
  destination: CheckedDestination;
  before: readonly FileReceipt[];
  index: number;
}>;

// Tool IDs, property order and JSON whitespace do not change an effect.
// Keep every argument value intact, including shell text and file bytes.
function effectKey({ name, arguments: raw }: ToolCall): string {
  try {
    const args = parseJsonPreservingNumbers(raw);
    if (args !== null && typeof args === "object" && !Array.isArray(args)) {
      const record = args as Record<string, unknown>;
      return stringifyJsonPreservingNumbers([
        name,
        Object.keys(record)
          .sort()
          .map((key) => [key, record[key]]),
      ]);
    }
  } catch {
    // Keep the literal argument for inputs the host cannot normalize.
  }
  return JSON.stringify([name, raw]);
}

export class CommandVerification {
  readonly kind = "command";
  private readonly root: string;
  private readonly command: string;
  private readonly controls: readonly string[];
  private readonly artifacts: readonly string[];
  private readonly pinned: readonly FileReceipt[];
  private readonly functionalFailure: boolean;
  private readonly edits = new Set<string>();
  private readonly refusedBatches = new Set<string>();
  private readonly invalidCopies = new Set<string>();
  private edit: Edit | undefined;
  private attempts = 0;
  private conflict = false;
  private structuredAcceptance = false;
  private proof: readonly FileReceipt[] | null = null;
  private reason = "CHAT_VERIFY_MISSING_COMMAND";
  correction?: ChatCorrection;
  readonly declaredEffectLimit: number | undefined;
  private batchSyntax: ReturnType<typeof checkedShellSyntax> = null;

  constructor(
    private readonly cwd: string,
    raw: Record<string, unknown>,
    private readonly contract: BigIntStats,
  ) {
    if (
      Object.keys(raw).some(
        (key) =>
          !["command", "controls", "artifacts", "effect_limit", "functional_failure"].includes(key),
      ) ||
      (raw.functional_failure !== undefined && raw.functional_failure !== true) ||
      typeof raw.command !== "string" ||
      !raw.command.trim() ||
      raw.command.length > 4096 ||
      /[\0\p{Cs}]/u.test(raw.command)
    )
      throw new Error("CHAT_VERIFY_COMMAND");
    this.command = raw.command;
    this.functionalFailure = raw.functional_failure === true;
    this.declaredEffectLimit = correctionEffects(raw.effect_limit);
    this.controls = paths(raw.controls);
    this.artifacts = paths(raw.artifacts);
    this.root = directory(cwd);
    const all = [...this.controls, ...this.artifacts];
    if (new Set(all).size !== all.length) throw new Error("CHAT_VERIFY_OVERLAP");
    this.distinct(all);
    this.pinned = this.read(this.controls);
  }

  // Existing aliases (including case-insensitive names) are indistinguishable
  // from the file they alias. Repeat when initially absent outputs appear.
  private distinct(names: readonly string[]): void {
    const ids = new Set([inode(this.contract)]);
    for (const path of names) {
      const { previous } = checkedDestination(this.cwd, path);
      if (!previous) continue;
      const id = inode(previous);
      if (ids.has(id)) throw new Error("CHAT_VERIFY_OVERLAP");
      ids.add(id);
    }
  }

  private read(names: readonly string[]): readonly FileReceipt[] {
    return names.map((path) => readBoundedFile(join(this.cwd, path)).receipt);
  }

  // Private compound recovery compares the original controls across processes,
  // including physical replacements with identical bytes.
  get controlIdentity(): string {
    return digest(JSON.stringify(this.pinned.map(({ identity, digest }) => [identity, digest])));
  }

  private unchanged(): boolean {
    try {
      if (directory(this.cwd) !== this.root) return false;
      this.distinct(this.controls);
      return same(this.pinned, this.read(this.controls));
    } catch {
      return false;
    }
  }

  private snapshot(): readonly FileReceipt[] | null {
    try {
      this.distinct([...this.controls, ...this.artifacts]);
      return this.read(this.artifacts);
    } catch {
      return null;
    }
  }

  // O PTY resolve cwd a partir do processo. O terminal restrito usa a
  // raiz da tarefa. Ambos seguem o link antes de interpretar "..".
  private sessionBase = false;
  useSessionBase(): void {
    this.sessionBase = true;
  }

  enableStructuredAcceptance(): void {
    this.structuredAcceptance = true;
  }

  private markedAcceptance(args: ToolArguments): boolean {
    return (
      this.structuredAcceptance && Object.hasOwn(args, "acceptance") && args.acceptance !== false
    );
  }

  private authorized(cwd: unknown): boolean {
    if (cwd !== undefined && cwd !== null && typeof cwd !== "string") return false;
    try {
      const base = this.sessionBase ? this.cwd : process.cwd();
      const path = !cwd || cwd === "." ? base : isAbsolute(cwd) ? cwd : base + sep + cwd;
      return directory(path) === this.root;
    } catch {
      return false;
    }
  }

  private fail(reason: string): string {
    this.proof = null;
    this.reason = reason;
    return reason;
  }

  get effectLimit(): number {
    return this.declaredEffectLimit ?? Number.MAX_SAFE_INTEGER;
  }

  get canDispatch(): boolean {
    return this.reason !== "CHAT_VERIFY_CONTROL_CHANGED";
  }

  private fact(files: readonly FileReceipt[], result: string): CorrectionFact {
    return {
      operation: digest(this.command),
      material: version(files.map((file) => file.digest)),
      result,
    };
  }

  private uncertain(reason: string): string {
    this.correction?.stop("uncertain-effect", reason);
    return this.fail(reason);
  }

  private checkProof() {
    if (!this.proof) return null;
    const current = this.snapshot();
    return current && same(this.proof, current)
      ? null
      : this.uncertain("CHAT_VERIFY_ARTIFACT_CHANGED");
  }

  private prepareEdit(args: ToolArguments, index: number): string | null {
    const { path, content } = args;
    const correction = this.correction;
    if (
      typeof path !== "string" ||
      typeof content !== "string" ||
      Buffer.byteLength(content) > maxBytes
    )
      return toolError(this.uncertain("CHAT_VERIFY_ARTIFACT_UNAVAILABLE"));
    const destination = checkedDestination(this.cwd, path);
    const before = this.snapshot();
    if (this.proof && (!before || !same(this.proof, before)))
      return toolError(this.uncertain("CHAT_VERIFY_ARTIFACT_CHANGED"));
    if (!before) return toolError(this.uncertain("CHAT_VERIFY_ARTIFACT_UNAVAILABLE"));
    if (correction?.active) {
      const digests = before.map((file) => file.digest);
      const current = version(digests);
      const candidate = version(digests.with(index, digest(content)));
      if (candidate === current || this.edits.has(candidate))
        return correction.rejectProgress("no-progress");
      for (const key of [current, candidate]) {
        if (!this.edits.has(key) && this.edits.size >= editHistoryLimit)
          return correction.rejectProgress("history-limit");
        this.edits.add(key);
      }
    }
    this.edit = { args, destination, before, index };
    return null;
  }

  editDestination(args: ToolArguments) {
    return this.edit?.args === args ? this.edit.destination : undefined;
  }

  private async observeEdit(edit: Edit, run: () => Promise<string>) {
    const result = await run();
    this.edit = undefined;
    const after = this.snapshot();
    const receipt = after && captureFile(this.cwd, edit.args, result);
    const written = after?.[edit.index];
    if (
      !receipt ||
      !written ||
      written.identity !== receipt.identity ||
      written.digest !== receipt.digest ||
      !edit.before.every(
        (file, i) =>
          i === edit.index ||
          (file.identity === after[i]?.identity && file.digest === after[i].digest),
      ) ||
      !this.unchanged()
    )
      this.uncertain("CHAT_VERIFY_ARTIFACT_CHANGED");
    else if (this.proof) this.fail("CHAT_VERIFY_ARTIFACT_CHANGED");
    return result;
  }

  private rememberRefusedBatch(effects: readonly ToolCall[], correction: ChatCorrection): void {
    if (!this.unchanged()) return;
    const artifacts = this.snapshot();
    if (!artifacts) {
      this.uncertain("CHAT_VERIFY_ARTIFACT_UNAVAILABLE");
      return;
    }
    const material = artifacts.map(({ identity, digest }) => [identity, digest]);
    const key = digest(
      JSON.stringify([this.controlIdentity, material, effects.map(effectKey).sort()]),
    );
    if (this.refusedBatches.has(key)) correction.rejectProgress("no-progress");
    // At most one entry per model response, within the existing turn budget.
    else this.refusedBatches.add(key);
  }

  private inspectInvalidCopies(effects: readonly ToolCall[], correction: ChatCorrection): void {
    const counts = new Map<string, number>();
    for (const call of effects) {
      if (call.name !== "terminal") continue;
      const { command } = parseToolArguments(call.arguments);
      if (typeof command === "string") counts.set(command, (counts.get(command) ?? 0) + 1);
    }
    let refused = 0;
    for (const [command, count] of counts) {
      if (count < 2 || checkedShellSyntax(command, this.sessionBase) !== "syntax-invalid") continue;
      this.invalidCopies.add(command);
      refused += count;
    }
    // Keep unrelated siblings on the ordinary dispatch path. If the
    // whole batch was rejected, publish the same fact as an isolated error.
    if (refused === effects.length)
      correction.observe("command", "invalid-command", this.fact(this.pinned, "syntax-invalid"));
  }

  // Inspect the entire batch before the first worker runs. This also covers
  // queued calls beyond the runtime's parallelism limit.
  batch(effects: readonly ToolCall[]): void {
    this.edit = undefined;
    this.invalidCopies.clear();
    const correction = this.correction;
    if (correction && this.checkProof()) return;
    this.conflict =
      effects.length > 1 &&
      effects.some((call) => {
        if (call.name !== "terminal") return false;
        const args = parseToolArguments(call.arguments);
        return args.command === this.command || this.markedAcceptance(args);
      });
    this.batchSyntax = null;
    this.conflict ||= Boolean(correction?.active && effects.length > 1);
    if (this.conflict) {
      this.fail("CHAT_VERIFY_CONCURRENT_COMMAND");
      if (correction?.active === "test") this.rememberRefusedBatch(effects, correction);
      return;
    }
    if (!correction) return;
    if (effects.length > 1) {
      this.inspectInvalidCopies(effects, correction);
      return;
    }
    const terminal = effects[0];
    if (terminal?.name !== "terminal") return;
    const args = parseToolArguments(terminal.arguments);
    // The syntax check opens a shell even though it cannot run the command.
    if (!this.markedAcceptance(args))
      this.batchSyntax = checkedShellSyntax(args.command, this.sessionBase);
  }

  beforeEffect(name: string, args: ToolArguments): string | null {
    const lost = this.correction && this.checkProof();
    if (lost) return toolError(lost);
    if (this.conflict)
      return toolError("CHAT_VERIFY_CONCURRENT_COMMAND: submit the test separately");
    const correction = this.correction;
    if (correction && (this.proof || correction.active) && !this.unchanged())
      return toolError(this.uncertain("CHAT_VERIFY_CONTROL_CHANGED"));
    if (background.has(name)) {
      correction?.signal("delegated");
      if (correction?.active) correction.stop("delegated", "CHAT_VERIFY_BACKGROUND_WORK");
      return toolError("CHAT_VERIFY_BACKGROUND_WORK");
    }
    if (name !== "terminal") {
      const index =
        name === "write_file" && typeof args.path === "string"
          ? this.artifacts.indexOf(args.path)
          : -1;
      if ((correction?.active || (correction && this.proof)) && index >= 0)
        return this.prepareEdit(args, index);
      if (correction?.active) {
        correction.stop("unknown", "CHAT_CORRECTION_STOPPED");
        return toolError("CHAT_CORRECTION_STOPPED");
      }
      return null;
    }
    const marked = this.markedAcceptance(args);
    if (
      marked &&
      (args.acceptance !== true ||
        args.command !== this.command ||
        typeof args.cwd !== "string" ||
        args.cwd === "" ||
        !this.authorized(args.cwd))
    )
      return toolError(
        this.fail("CHAT_VERIFY_ACCEPTANCE_MISMATCH") +
          ": test not started; supply the exact command from the request and the chat directory",
      );
    if (typeof args.command === "string" && this.invalidCopies.has(args.command))
      return toolError("CHAT_VERIFY_INVALID_SYNTAX");
    if (args.command !== this.command) {
      if (this.batchSyntax === "syntax-invalid") {
        const fact = this.fact(this.pinned, "syntax-invalid");
        if (correction?.active === "command") correction.allow("command", fact, true);
        else if (correction?.active) correction.stop("unknown", "CHAT_CORRECTION_STOPPED");
        else correction?.observe("command", "invalid-command", fact);
        return toolError("CHAT_VERIFY_INVALID_SYNTAX");
      }
      if (!correction?.active) return null;
      correction.stop("unknown", "CHAT_CORRECTION_STOPPED");
      return toolError("CHAT_VERIFY_MISSING_COMMAND");
    }
    if (!this.unchanged()) return toolError(this.fail("CHAT_VERIFY_CONTROL_CHANGED"));
    if (!marked && !this.authorized(args.cwd)) return toolError(this.fail("CHAT_VERIFY_WRONG_CWD"));
    if (marked && correction) this.batchSyntax = checkedShellSyntax(args.command, this.sessionBase);
    if (correction?.active === "command") {
      const fact = this.fact(this.pinned, this.batchSyntax ?? "unknown");
      if (!correction.allow("command", fact, this.batchSyntax === "syntax-valid"))
        return toolError("CHAT_CORRECTION_STOPPED");
    } else if (correction) {
      const material = this.snapshot();
      if (material && !correction.allow("test", this.fact(material, "test"), true))
        return toolError("CHAT_CORRECTION_STOPPED");
      if (!material && correction.active === "test") {
        correction.stop("missing-input", "CHAT_CORRECTION_STOPPED");
        return toolError("CHAT_CORRECTION_STOPPED");
      }
    }
    return null;
  }

  // The ordinary policy, reservation, tool and timeout remain authoritative.
  // Never start a command ourselves or synthesize a successful tool result.
  async observe(name: string, args: ToolArguments, run: () => Promise<string>): Promise<string> {
    if (name === "write_file" && this.edit?.args === args) return this.observeEdit(this.edit, run);
    if (name !== "terminal") return run();
    if (args.command !== this.command) {
      const result = await run();
      if (this.correction) {
        const outcome = testOutcome(result);
        if (outcome !== "passed")
          this.correction.stop(
            outcome === "refused" ? "refused" : "uncertain-effect",
            "CHAT_VERIFY_MISSING_COMMAND",
          );
      }
      return result;
    }
    this.attempts++;
    this.fail("CHAT_VERIFY_COMMAND_FAILED");
    const before = this.snapshot();
    const result = await run();
    if (!this.unchanged()) this.uncertain("CHAT_VERIFY_CONTROL_CHANGED");
    else if (!this.authorized(args.cwd)) this.uncertain("CHAT_VERIFY_WRONG_CWD");
    else {
      const after = this.snapshot();
      // The receipt belongs to the dispatched literal. Other terminal results
      // and conversation messages never enter this opt-in branch.
      const outcome = testOutcome(
        result,
        Boolean(this.correction && this.functionalFailure && this.batchSyntax === "syntax-valid"),
      );
      if ((outcome === "passed" || this.correction) && before && (!after || !same(before, after)))
        this.uncertain("CHAT_VERIFY_ARTIFACT_CHANGED");
      else if (outcome === "passed") {
        if (!before || !after) this.uncertain("CHAT_VERIFY_ARTIFACT_UNAVAILABLE");
        else {
          this.proof = after;
          if (this.correction?.active === "command")
            this.correction.verified("command", this.fact(this.pinned, "syntax-valid"));
          else this.correction?.verified("test", this.fact(after, "test"));
        }
      } else if (outcome === "failed" && before && after) {
        if (this.correction?.active === "command")
          this.correction.verified("command", this.fact(this.pinned, "syntax-valid"));
        this.correction?.observe("test", "test-failed", this.fact(before, "test"));
      } else {
        this.correction?.stop(
          outcome === "refused" ? "refused" : "uncertain-effect",
          "CHAT_VERIFY_COMMAND_FAILED",
        );
      }
    }
    return result;
  }

  check(phase: "tools" | "final"): string | null {
    if (!this.canDispatch || !this.unchanged()) {
      const reason = "CHAT_VERIFY_CONTROL_CHANGED";
      return this.correction?.used.effects ? this.uncertain(reason) : this.fail(reason);
    }
    const lost = this.checkProof();
    if (lost && this.correction) return lost;
    if (this.proof || phase === "tools") return null;
    if (this.reason === "CHAT_VERIFY_MISSING_COMMAND") this.correction?.signal("missing-test");
    else if (this.reason === "CHAT_VERIFY_WRONG_CWD") this.correction?.signal("environment");
    else if (this.reason === "CHAT_VERIFY_COMMAND_FAILED") this.correction?.reportTestFailure();
    return this.reason;
  }

  extra(success: boolean): AuxEnvelopeExtra {
    const proof = success ? this.proof : null;
    return {
      delivery: {
        status: proof ? "validated" : "failed",
        receipt: {
          mode: this.kind,
          proof: proof ? "terminal" : null,
          attempts: this.attempts,
          command_sha256: digest(this.command),
          controls_sha256: this.pinned.map((file) => file.digest),
          artifacts_sha256: proof?.map((file) => file.digest) ?? [],
        },
      },
    };
  }
}
