import { randomUUID } from "node:crypto";
import type { AuxEnvelopeExtra } from "../conversation/envelope.js";
import type { ChatWriteIntent } from "../state/chat-intent.js";
import { parseToolArguments } from "../tools/arguments.js";
import { toolError } from "../tools/envelope.js";
import type { ToolArguments } from "../tools/types.js";
import type { ToolCall } from "../transports/index.js";
import { prepareRules, type Rule } from "./chat-obligations-contract.js";
import { evaluateObligations, observePlan, type ObligationEvidence } from "./chat-obligations.js";
import { digest, sameTarget, type FileReceipt } from "./chat-recovery-file.js";
import { prepareVerification, verificationSource, type Verification } from "./chat-verification.js";

type Source = ReturnType<typeof verificationSource>;

export function loadChatVerification(
  cwd: string,
  source: string,
  request: string,
): Verification | CompositeVerification {
  try {
    const input = verificationSource(cwd, source);
    if (typeof input.data === "object" && input.data && Object.hasOwn(input.data, "version"))
      return new CompositeVerification(cwd, input, request);
    return prepareVerification(cwd, input, input.data);
  } catch {
    throw new Error("CHAT_VERIFY_INVALID_CONTRACT");
  }
}

function mismatch(): never {
  throw new Error("CHAT_VERIFY_RECOVERY_MISMATCH");
}

function assignment(id: string, request: string, contractDigest: string) {
  return Object.freeze({ id, revision: digest(JSON.stringify([id, request, contractDigest])) });
}

function refused(result: string) {
  const response = JSON.parse(result) as Record<string, unknown>;
  return typeof response.error === "string" && response.refusal === "final";
}

export class CompositeVerification {
  readonly kind = "obligations";
  readonly contractDigest: string;
  readonly requiresReread: boolean;
  private readonly prepared: ReturnType<typeof prepareRules>;
  private plan: ReturnType<typeof observePlan>;
  private readonly events = new Map<string, ObligationEvidence>();
  private sequence = 0;

  constructor(cwd: string, input: Source, request: string) {
    this.contractDigest = input.receipt.digest;
    this.prepared = prepareRules(
      cwd,
      input,
      assignment(randomUUID(), request, this.contractDigest),
    );
    this.plan = observePlan(this.prepared);
    this.requiresReread = this.plan.obligations.some((item) => item.kind === "reread");
  }

  get id() {
    return this.plan.task.id;
  }

  get canDispatch() {
    return this.prepared.rules.every(({ verifier }) => !verifier || verifier.canDispatch);
  }

  useSessionBase(): void {
    for (const { verifier } of this.prepared.rules)
      if (verifier?.kind === "command") verifier.useSessionBase();
  }

  private file(path: unknown) {
    return this.prepared.rules.find(
      ({ item, verifier }) =>
        item.kind === "file" && verifier?.kind === "file" && verifier.destination.path === path,
    );
  }

  private command(literal: unknown) {
    return this.prepared.rules.find(
      ({ item, literal: target }) => item.kind === "command" && target === literal,
    );
  }

  destination(args: ToolArguments) {
    const verifier = this.file(args.path)?.verifier;
    if (verifier?.kind !== "file") mismatch();
    return verifier.destination;
  }

  // One number per response, independent of worker order. Invalidate only
  // reads of the target actually proposed in this batch.
  batch(effects: readonly ToolCall[]): void {
    this.sequence++;
    const writes = effects
      .filter((call) => call.name === "write_file")
      .map((call) => parseToolArguments(call.arguments).path);
    for (const { item, verifier } of this.prepared.rules) {
      if (verifier?.kind === "command") verifier.batch(effects);
      if (item.kind === "file" && verifier?.kind === "file")
        verifier.batch(writes.includes(verifier.destination.path) ? effects : []);
    }
  }

  private remember(rule: Rule, blocked = false) {
    const { id } = rule.item;
    this.events.set(id, blocked ? this.plan.blocked(id) : this.plan.evidence(id, this.sequence));
  }

  // Only declared effects can pass the normal reservation, registry, approval
  // and timeout path. A contract never causes a dispatch by itself.
  beforeEffect(name: string, args: ToolArguments): string | null {
    const rule =
      name === "write_file"
        ? this.file(args.path)
        : name === "terminal"
          ? this.command(args.command)
          : null;
    if (!rule?.verifier) return toolError("CHAT_VERIFY_ONLY_TARGET");
    this.assertCurrent();
    const rejection = rule.verifier.beforeEffect(name, args);
    if (rejection)
      this.remember(rule, rule.verifier.kind === "file" && rule.verifier.writeIdentity !== null);
    return rejection;
  }

  async observe(name: string, args: ToolArguments, run: () => Promise<string>): Promise<string> {
    if (name !== "terminal") return run();
    const rule = this.command(args.command);
    if (rule?.verifier?.kind !== "command") mismatch();
    const result = await rule.verifier.observe(name, args, run);
    this.remember(rule, refused(result));
    return result;
  }

  observeRead(args: ToolArguments, result: string): void {
    for (const rule of this.prepared.rules) {
      const { item, verifier } = rule;
      if (item.kind !== "reread" || verifier?.kind !== "file") continue;
      const before = verifier.rereadIdentity;
      verifier.observeRead(args, result);
      if (verifier.rereadIdentity !== before) this.remember(rule);
    }
  }

  record(args: ToolArguments, file: FileReceipt | null): void {
    const rule = this.file(args.path);
    if (rule?.verifier?.kind !== "file") mismatch();
    rule.verifier.record(file, "write_file");
    this.remember(rule);
    if (file && !rule.verifier.writeIdentity) throw new Error("CHAT_EFFECT_UNCERTAIN");
  }

  // The private marker belongs to the first durable reservation only. A
  // second effect clears both it and its intent in ChatEffects.reserve.
  private binding(intent: ChatWriteIntent, file: FileReceipt) {
    const { target, digest: bytes, identity } = file;
    const task = assignment(intent.pending, intent.request, this.contractDigest);
    return {
      task,
      compound: digest(
        JSON.stringify([
          "obligations-v1",
          intent.sessionId,
          intent.createdAtMs,
          task.id,
          task.revision,
          this.prepared.materials,
          target,
          bytes,
          identity,
        ]),
      ),
    };
  }

  seal(intent: ChatWriteIntent, file: FileReceipt): FileReceipt {
    this.assertCurrent();
    const { task, compound } = this.binding(intent, file);
    if (task.id !== this.id || task.revision !== this.plan.task.revision) mismatch();
    return { ...file, compound };
  }

  reconcile(intent: ChatWriteIntent, file: FileReceipt, input: string): void {
    if (input !== intent.request && input !== "continue" && input !== "Pode continuar.") mismatch();
    this.assertCurrent();
    const { task, compound } = this.binding(intent, file);
    if (!file.compound || file.compound !== compound) mismatch();
    const rule = this.prepared.rules.find(
      ({ item, verifier }) =>
        item.kind === "file" &&
        verifier?.kind === "file" &&
        sameTarget(file, verifier.destination.cwd, { path: verifier.destination.path }),
    );
    if (rule?.verifier?.kind !== "file") mismatch();
    rule.verifier.reconcile(file);
    this.plan = observePlan({ ...this.prepared, task });
    // A verified write in the interrupted process precedes every possible
    // dispatch here. All other evidence must be acquired afresh.
    this.sequence = 1;
    this.remember(rule);
  }

  assertCurrent(): void {
    if (!this.prepared.current()) mismatch();
    for (const { verifier } of this.prepared.rules)
      if (verifier?.kind === "command" && verifier.check("tools")) mismatch();
  }

  // Terminal/proposal limits stop the loop as usual. Ordinary missing proof
  // is an independent delivery verdict even if the model finished normally.
  check(phase: "tools" | "final"): string | null {
    if (phase === "tools") {
      for (const { item, verifier } of this.prepared.rules) {
        if (item.kind === "reread") continue;
        const error = verifier?.check("tools");
        if (error) return error;
      }
    }
    return null;
  }

  result() {
    return evaluateObligations(this.plan.snapshot(), [...this.events.values()]);
  }

  extra(): AuxEnvelopeExtra {
    const result = this.result();
    return {
      delivery: { status: result.status, receipt: { mode: "obligations", version: 1, ...result } },
    };
  }
}
