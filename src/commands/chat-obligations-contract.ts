import { join, sep } from "node:path";
import type { ToolArguments } from "../tools/types.js";
import type { CommandVerification } from "./chat-command-verification.js";
import { chatWriteRoot } from "../state/chat-intent.js";
import { digest, readBoundedFile, type FileReceipt } from "./chat-recovery-file.js";
import {
  ChatVerification,
  prepareVerification,
  verificationSource,
  type Verification,
} from "./chat-verification.js";

export type Task = Readonly<{ id: string; revision: string }>;
export type Obligation = Readonly<{
  id: string;
  kind: "file" | "command" | "reread" | "review";
  required: boolean;
}>;

export type Rule = Readonly<{
  item: Obligation;
  verifier: FileObligation | CommandVerification | null;
  after: readonly string[];
  literal?: string;
}>;

// The existing guard validates proposals, captures the host's result and
// verifies the current file. The compound plan additionally needs to know
// that this receipt followed an accepted proposal in this particular task.
class FileObligation extends ChatVerification {
  private readonly original = this.destination.previous
    ? readBoundedFile(join(this.destination.cwd, this.destination.path)).receipt
    : null;
  private proposal: string | null = null;
  private confirmed: string | null = null;

  override beforeEffect(name: string, args: ToolArguments): string | null {
    const rejection = super.beforeEffect(name, args);
    if (name === "write_file")
      this.proposal =
        rejection === null && typeof args.content === "string" ? digest(args.content) : null;
    return rejection;
  }

  override record(receipt: FileReceipt | null, proof: "write_file" | "reconciled"): void {
    super.record(receipt && { ...receipt }, proof);
    // Reconciliation needs the persisted task/intent binding. A legacy
    // receipt on its own cannot attest the current compound assignment.
    this.confirmed =
      proof === "write_file" &&
      receipt &&
      receipt.digest === this.proposal &&
      receipt.identity !== this.original?.identity
        ? receipt.identity
        : null;
    this.proposal = null;
  }

  // This capability stays on the internal rule. The public record() port
  // continues to reject a bare reconciled receipt from another assignment.
  reconcile(receipt: FileReceipt): void {
    super.record({ ...receipt }, "reconciled");
    if (!this.originalIntact() || this.checkFile())
      throw new Error("CHAT_VERIFY_RECOVERY_MISMATCH");
    this.confirmed = receipt.identity;
  }

  originalIntact(): boolean {
    if (!this.original) return false;
    try {
      const { receipt } = readBoundedFile(this.original.target);
      return receipt.identity === this.original.identity && receipt.digest === this.original.digest;
    } catch {
      // No independent command proof can rely on a missing or unreadable original.
      return false;
    }
  }

  // A host veto can also precede dispatch without reaching batch().
  invalidateRead(): void {
    this.reread = null;
  }

  get rereadIdentity(): symbol | null {
    return this.confirmed ? this.reread : null;
  }

  get writeIdentity(): string | null {
    return this.confirmed;
  }
}

const maximum = 16;

function invalid(): never {
  throw new Error("CHAT_VERIFY_INVALID_CONTRACT");
}

function fields(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

function identifier(id: unknown): id is string {
  return (
    typeof id === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(id) &&
    !(id in Object.prototype) &&
    id !== "prototype"
  );
}

function unique(seen: Set<string>, value: string): void {
  if (seen.has(value)) invalid();
  seen.add(value);
}

function declarations(data: unknown) {
  if (
    !fields(data) ||
    data.version !== 1 ||
    Object.keys(data).length !== 2 ||
    !Array.isArray(data.obligations) ||
    data.obligations.length > maximum
  )
    invalid();

  const ids = new Set<string>();
  const reads = new Set<string>();
  const reviews = new Set<string>();
  const entries = (data.obligations as unknown[]).map((raw) => {
    if (!fields(raw) || Object.keys(raw).length !== 4) invalid();
    const { id, kind, required, criterion, file, files } = raw;
    if (!identifier(id) || typeof required !== "boolean") invalid();
    unique(ids, id);
    const item = { id, required };
    if (kind === "reread" && identifier(file)) {
      unique(reads, file);
      return { ...item, kind, references: [file] } as const;
    }
    if (
      kind === "review" &&
      Array.isArray(files) &&
      files.length &&
      files.length <= maximum &&
      files.every(identifier) &&
      new Set(files).size === files.length
    ) {
      unique(reviews, [...files].sort().join(":"));
      return { ...item, kind, references: files } as const;
    }
    if (
      (kind === "file" || kind === "command") &&
      fields(criterion) &&
      !Object.hasOwn(criterion, "reread")
    )
      return { ...item, kind, criterion } as const;
    return invalid();
  });
  if (!entries.some((item) => item.required)) invalid();
  return { entries, reads };
}

// No guessing from a basename. Treat potentially aliased spellings as a
// conflict even before the outputs exist on a case-insensitive filesystem.
function distinctMaterials(outputs: Set<string>, controls: Set<string>) {
  const names = new Set<string>();
  for (const path of [...outputs, ...controls]) {
    const key = path.normalize("NFD").toUpperCase();
    unique(names, key);
  }
  for (const key of names) {
    let end = key.indexOf("/");
    while (end !== -1) {
      if (names.has(key.slice(0, end))) invalid();
      end = key.indexOf("/", end + 1);
    }
  }
}

export function prepareObligations(cwd: string, source: string, task: Task) {
  return prepareRules(cwd, verificationSource(cwd, source), task);
}

export function prepareRules(
  cwd: string,
  input: ReturnType<typeof verificationSource>,
  task: Task,
) {
  if (cwd.split(sep).includes("..")) invalid();
  if (!identifier(task.id) || !identifier(task.revision)) invalid();
  const assignment = Object.freeze({ id: task.id, revision: task.revision });
  const { rootIdentity } = chatWriteRoot(cwd);
  const { entries, reads } = declarations(input.data);

  const files = new Map<string, FileObligation>();
  const destinations = new Map<string, string>();
  const controls = new Set<string>();
  const outputs = new Set<string>();
  const commands = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== "file") continue;
    const criterion = reads.has(entry.id) ? { ...entry.criterion, reread: true } : entry.criterion;
    const file = prepareVerification(cwd, input, criterion, FileObligation);
    if (!(file instanceof FileObligation) || /\p{Cs}/u.test(file.destination.path)) invalid();
    unique(outputs, file.destination.path);
    files.set(entry.id, file);
    destinations.set(file.destination.path, entry.id);
  }
  const rules = entries.map((entry): Rule => {
    const { id, kind, required } = entry;
    const item = Object.freeze({ id, kind, required });
    if (entry.kind === "file") return { item, verifier: files.get(id) ?? invalid(), after: [] };
    if (entry.kind === "reread" || entry.kind === "review") {
      if (entry.references.some((file) => !files.has(file))) invalid();
      return {
        item,
        verifier: entry.kind === "reread" ? (files.get(entry.references[0]) ?? invalid()) : null,
        after: entry.references,
      };
    }
    const verifier = prepareVerification(cwd, input, entry.criterion);
    if (verifier.kind !== "command") invalid();
    // The simple command constructor already checked both path lists,
    // pinned the controls and rejected overlap within this command.
    const spec = entry.criterion as { command: string; controls: string[]; artifacts: string[] };
    unique(commands, spec.command);
    for (const path of spec.controls) controls.add(path);
    const after: string[] = [];
    for (const path of spec.artifacts) {
      outputs.add(path);
      const file = destinations.get(path);
      if (file) after.push(file);
    }
    return { item, verifier, after, literal: spec.command };
  });
  distinctMaterials(outputs, controls);

  function current() {
    try {
      const { receipt } = readBoundedFile(input.path);
      return (
        chatWriteRoot(cwd).rootIdentity === rootIdentity &&
        receipt.identity === input.receipt.identity &&
        receipt.digest === input.receipt.digest
      );
    } catch {
      // A missing, unreadable or ambiguous source invalidates the whole plan.
      return false;
    }
  }
  const materials = digest(
    JSON.stringify([
      rootIdentity,
      input.receipt.identity,
      input.receipt.digest,
      ...rules.map(({ verifier }) =>
        verifier?.kind === "command" ? verifier.controlIdentity : null,
      ),
    ]),
  );
  return { task: assignment, rules, current, materials };
}

// Publish only the host methods. TypeScript's private fields are writable
// properties at runtime and include the criteria and current proof.
export function hostVerifier(verifier: Verification) {
  const common = {
    batch: verifier.batch.bind(verifier),
    beforeEffect: verifier.beforeEffect.bind(verifier),
    check: verifier.check.bind(verifier),
    extra: verifier.extra.bind(verifier),
  };
  if (verifier.kind === "command")
    return Object.freeze({
      ...common,
      kind: verifier.kind,
      get canDispatch() {
        return verifier.canDispatch;
      },
      useSessionBase: verifier.useSessionBase.bind(verifier),
      observe: verifier.observe.bind(verifier),
    });
  const { destination } = verifier;
  if (destination.previous) Object.freeze(destination.previous);
  return Object.freeze({
    ...common,
    kind: verifier.kind,
    get canDispatch() {
      return verifier.canDispatch;
    },
    destination: Object.freeze({ ...destination }),
    contractDigest: verifier.contractDigest,
    requiresReread: verifier.requiresReread,
    observeResponse: verifier.observeResponse.bind(verifier),
    canRetainRequest: verifier.canRetainRequest.bind(verifier),
    observeRead: verifier.observeRead.bind(verifier),
    record: verifier.record.bind(verifier),
    checkFile: verifier.checkFile.bind(verifier),
  });
}
