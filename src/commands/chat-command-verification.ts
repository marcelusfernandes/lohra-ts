import { realpathSync, statSync, type BigIntStats } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import type { AuxEnvelopeExtra } from "../conversation/envelope.js";
import { parseToolArguments } from "../tools/arguments.js";
import { toolError } from "../tools/envelope.js";
import { checkedDestination } from "../tools/filesystem.js";
import type { ToolArguments } from "../tools/types.js";
import type { ToolCall } from "../transports/index.js";
import { digest, readBoundedFile, type FileReceipt } from "./chat-recovery-file.js";
import {
  checkedShellSyntax,
  correctionEffects,
  type ChatCorrection,
} from "./chat-verification-correction.js";
import type { CorrectionFact } from "../conversation/correction.js";

// These can leave children working between two batches. A result from the
// launching tool alone would not prove that its descendants have settled.
const background = new Set(["spawn_session", "steer_session", "run_workflow", "workflow_steer"]);

function testOutcome(result: string) {
  const value = JSON.parse(result) as Record<string, unknown> | null;
  if (value?.refusal === "final" && value.ok === false) return "refused";
  if (
    value?.ok === true &&
    typeof value.exit_code === "number" &&
    Number.isInteger(value.exit_code) &&
    value.exit_code > 0 &&
    value.exit_code !== 2 &&
    value.exit_code <= 125 &&
    typeof value.stdout === "string" &&
    typeof value.stderr === "string" &&
    Object.keys(value).length === 4
  )
    return "failed";
  if (passed(result)) return "passed";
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

// Only called on the original dispatch result, never on assistant text,
// persisted tool calls, stdout, or a result reported by another tool.
function passed(result: string): boolean {
  try {
    const value = JSON.parse(result) as Record<string, unknown> | null;
    return (
      value?.ok === true &&
      value.exit_code === 0 &&
      typeof value.stdout === "string" &&
      typeof value.stderr === "string" &&
      Object.keys(value).length === 4
    );
  } catch {
    return false;
  }
}

export class CommandVerification {
  readonly kind = "command";
  private readonly root: string;
  private readonly command: string;
  private readonly controls: readonly string[];
  private readonly artifacts: readonly string[];
  private readonly pinned: readonly FileReceipt[];
  private attempts = 0;
  private conflict = false;
  private proof: readonly FileReceipt[] | null = null;
  private reason = "CHAT_VERIFY_MISSING_COMMAND";
  correction?: ChatCorrection;
  readonly effectLimit: number;
  private batchSyntax: ReturnType<typeof checkedShellSyntax> = null;

  constructor(
    private readonly cwd: string,
    raw: Record<string, unknown>,
    private readonly contract: BigIntStats,
  ) {
    if (
      Object.keys(raw).some(
        (key) => !["command", "controls", "artifacts", "effect_limit"].includes(key),
      ) ||
      typeof raw.command !== "string" ||
      !raw.command.trim() ||
      raw.command.length > 4096 ||
      /[\0\p{Cs}]/u.test(raw.command)
    )
      throw new Error("CHAT_VERIFY_COMMAND");
    this.command = raw.command;
    this.effectLimit = correctionEffects(raw.effect_limit);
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

  get canDispatch(): boolean {
    return this.reason !== "CHAT_VERIFY_CONTROL_CHANGED";
  }

  private fact(files: readonly FileReceipt[], result: string): CorrectionFact {
    return {
      operation: digest(this.command),
      material: digest(JSON.stringify(files.map((file) => file.digest))),
      result,
    };
  }

  // Inspect the entire batch before the first worker runs. This also covers
  // queued calls beyond the runtime's parallelism limit.
  batch(effects: readonly ToolCall[]): void {
    this.conflict =
      effects.length > 1 &&
      effects.some(
        (call) =>
          call.name === "terminal" && parseToolArguments(call.arguments).command === this.command,
      );
    this.batchSyntax = null;
    this.conflict ||= Boolean(this.correction?.active && effects.length > 1);
    if (this.conflict || !this.correction) {
      if (this.conflict) this.fail("CHAT_VERIFY_CONCURRENT_COMMAND");
      return;
    }
    const terminal = effects[0];
    if (effects.length !== 1 || terminal?.name !== "terminal") return;
    const { command } = parseToolArguments(terminal.arguments);
    this.batchSyntax = checkedShellSyntax(command, this.sessionBase);
  }

  beforeEffect(name: string, args: ToolArguments): string | null {
    if (this.conflict)
      return toolError("CHAT_VERIFY_CONCURRENT_COMMAND: submit the test separately");
    const correction = this.correction;
    if (background.has(name)) {
      correction?.signal("delegated");
      if (correction?.active) correction.stop("delegated", "CHAT_VERIFY_BACKGROUND_WORK");
      return toolError("CHAT_VERIFY_BACKGROUND_WORK");
    }
    if (name !== "terminal") {
      if (
        correction?.active &&
        !(
          name === "write_file" &&
          typeof args.path === "string" &&
          this.artifacts.includes(args.path)
        )
      ) {
        correction.stop("unknown", "CHAT_CORRECTION_STOPPED");
        return toolError("CHAT_CORRECTION_STOPPED");
      }
      return null;
    }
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
    if (!this.authorized(args.cwd)) return toolError(this.fail("CHAT_VERIFY_WRONG_CWD"));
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
    if (!this.unchanged()) this.fail("CHAT_VERIFY_CONTROL_CHANGED");
    else if (!this.authorized(args.cwd)) this.fail("CHAT_VERIFY_WRONG_CWD");
    else {
      const after = this.snapshot();
      const outcome = this.correction ? testOutcome(result) : passed(result) ? "passed" : "unknown";
      if (outcome === "passed") {
        if (!before) this.fail("CHAT_VERIFY_ARTIFACT_UNAVAILABLE");
        else if (!after || !same(before, after)) this.fail("CHAT_VERIFY_ARTIFACT_CHANGED");
        else {
          this.proof = after;
          if (this.correction?.active === "command")
            this.correction.verified("command", this.fact(this.pinned, "syntax-valid"));
          else this.correction?.verified("test", this.fact(after, "test"));
        }
      } else if (
        outcome === "failed" &&
        this.batchSyntax === "syntax-valid" &&
        before &&
        after &&
        same(before, after)
      ) {
        if (this.correction?.active === "command")
          this.correction.verified("command", this.fact(this.pinned, "syntax-valid"));
        this.correction?.observe("test", "test-failed", this.fact(before, "test"));
      } else if (this.correction) {
        this.correction.stop(
          outcome === "refused" ? "refused" : "uncertain-effect",
          "CHAT_VERIFY_COMMAND_FAILED",
        );
      }
    }
    return result;
  }

  check(phase: "tools" | "final"): string | null {
    if (!this.canDispatch || !this.unchanged()) return this.fail("CHAT_VERIFY_CONTROL_CHANGED");
    if (this.proof) {
      const current = this.snapshot();
      if (!current || !same(this.proof, current)) this.fail("CHAT_VERIFY_ARTIFACT_CHANGED");
    }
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
