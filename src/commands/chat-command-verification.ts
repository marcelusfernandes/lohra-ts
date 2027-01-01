import { realpathSync, statSync, type BigIntStats } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import type { AuxEnvelopeExtra } from "../conversation/envelope.js";
import { parseToolArguments } from "../tools/arguments.js";
import { toolError } from "../tools/envelope.js";
import { checkedDestination } from "../tools/filesystem.js";
import type { ToolArguments } from "../tools/types.js";
import type { ToolCall } from "../transports/index.js";
import { digest, readBoundedFile, type FileReceipt } from "./chat-recovery-file.js";

// These can leave children working between two batches. A result from the
// launching tool alone would not prove that its descendants have settled.
const background = new Set(["spawn_session", "steer_session", "run_workflow", "workflow_steer"]);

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

  constructor(
    private readonly cwd: string,
    raw: Record<string, unknown>,
    private readonly contract: BigIntStats,
  ) {
    if (
      Object.keys(raw).length !== 3 ||
      typeof raw.command !== "string" ||
      !raw.command.trim() ||
      raw.command.length > 4096 ||
      /[\0\p{Cs}]/u.test(raw.command)
    )
      throw new Error("CHAT_VERIFY_COMMAND");
    this.command = raw.command;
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

  // Inspect the entire batch before the first worker runs. This also covers
  // queued calls beyond the runtime's parallelism limit.
  batch(effects: readonly ToolCall[]): void {
    this.conflict =
      effects.length > 1 &&
      effects.some(
        (call) =>
          call.name === "terminal" && parseToolArguments(call.arguments).command === this.command,
      );
    if (this.conflict) this.fail("CHAT_VERIFY_CONCURRENT_COMMAND");
  }

  beforeEffect(name: string, args: ToolArguments): string | null {
    if (this.conflict)
      return toolError("CHAT_VERIFY_CONCURRENT_COMMAND: submit the test separately");
    if (background.has(name)) return toolError("CHAT_VERIFY_BACKGROUND_WORK");
    if (name !== "terminal" || args.command !== this.command) return null;
    if (!this.unchanged()) return toolError(this.fail("CHAT_VERIFY_CONTROL_CHANGED"));
    if (!this.authorized(args.cwd)) return toolError(this.fail("CHAT_VERIFY_WRONG_CWD"));
    return null;
  }

  // The ordinary policy, reservation, tool and timeout remain authoritative.
  // Never start a command ourselves or synthesize a successful tool result.
  async observe(name: string, args: ToolArguments, run: () => Promise<string>): Promise<string> {
    if (name !== "terminal" || args.command !== this.command) return run();
    this.attempts++;
    this.fail("CHAT_VERIFY_COMMAND_FAILED");
    const before = this.snapshot();
    const result = await run();
    if (!this.unchanged()) this.fail("CHAT_VERIFY_CONTROL_CHANGED");
    else if (!this.authorized(args.cwd)) this.fail("CHAT_VERIFY_WRONG_CWD");
    else if (passed(result)) {
      if (!before) this.fail("CHAT_VERIFY_ARTIFACT_UNAVAILABLE");
      else {
        const after = this.snapshot();
        if (!after || !same(before, after)) this.fail("CHAT_VERIFY_ARTIFACT_CHANGED");
        else this.proof = after;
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
    return this.proof || phase === "tools" ? null : this.reason;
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
