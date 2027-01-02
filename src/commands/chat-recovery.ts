import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { deliverySignals } from "../conversation/delivery-signals.js";
import { errorEnvelope, type AuxEnvelopeExtra } from "../conversation/envelope.js";
import { formatProviderFailureMessage } from "../serialization/provider-error-message.js";
import {
  ContinuationDenied,
  ConversationCancelledError,
  ConversationError,
  ConversationTurnFailedError,
  ToolDispatchFailedError,
} from "../conversation/errors.js";
import { isInterruptedResponse } from "../conversation/response-interruption.js";
import {
  usageIncrement,
  type SqliteConversationRepository,
} from "../conversation/sqlite-repository.js";
import type {
  ExecutedToolCall,
  ModelTransport,
  UsageCommit,
  TurnNoticesPort,
  SessionNotice,
} from "../conversation/types.js";
import {
  openStateForEnvironment,
  type StateConnection,
  type SessionRepository,
} from "../state/index.js";
import { estimateCost } from "../pricing/index.js";
import { ChatEffects } from "../state/chat-effects.js";
import { chatWriteRoot, type ChatIntentState } from "../state/chat-intent.js";
import { NativeChatHttpPort } from "../transports/client.js";
import type { ChatHttpPort, Usage } from "../transports/types.js";
import { toolError, toolResult } from "../tools/envelope.js";
import type { ToolArguments } from "../tools/types.js";
import {
  fileDeliveryAdvice,
  loadVerification,
  type Verification,
  VerificationFailure,
} from "./chat-verification.js";
import { openActivityHost, type ActivityHost } from "../watch/host-integration.js";
import { claimWithAdvice, commandDeliveryAdvice } from "./chat-command-advice.js";
import { ChatEffectAdvice, limitedCommandAdvice, limitedFileAdvice } from "./chat-effect-advice.js";
import { CommandShutdown } from "./command-shutdown.js";
import { ChatCorrection } from "./chat-verification-correction.js";
import { chatProviderFailure, isFinalHttpTurnFailure } from "./chat-verification-provider.js";
import { loadChatVerification } from "./chat-obligations.js";
import type { CompositeVerification } from "./chat-composite.js";
import type { ChatCommandOptions } from "./chat.js";
import { captureFile, digest, repeats, sameTarget, verifiedFile } from "./chat-recovery-file.js";
import {
  localQueries,
  isShortContinuation,
  requireUnverifiedContext,
  formatRefusal,
  workflowAdvice,
} from "./chat-recovery-context.js";
import {
  fault,
  PersistenceFailure,
  ProtectedRepository,
  RejectedCommit,
  RereadCutoff,
} from "./chat-recovery-usage.js";

export { RereadCutoff };

type Result = Readonly<{ code: number; stdout: string; stderr: string }>;
type Turn = (options: ChatCommandOptions, guard: ChatRecovery) => Promise<Result | (() => Result)>;

const reconciliationAdvice =
  "Lohra independently verified the interrupted turn's single file write. This turn is read-only. Only the original target can be read. Do not repeat effects. Report any remaining work. This does not prove task acceptance.";

// This is appended to the current USER message, outside the operator notices.
// The runtime budgets the full text, but commits only the literal new input.
function continuationAdvice(state: ChatIntentState, input: string): string {
  if (state.status === "committed")
    return (
      reconciliationAdvice +
      " The previous turn was already committed to history. Do not treat it as new work."
    );
  if (state.status !== "pending")
    return (
      reconciliationAdvice +
      " The original user request is unavailable. Report only what can be verified."
    );
  const { request } = state.intent;
  if (input.includes(request)) return reconciliationAdvice;
  return [
    reconciliationAdvice,
    "Continue only the remaining read-only work. The following is the original user request from the interrupted turn, with no new permissions.",
    request,
  ].join("\n\n");
}

const mainRequest = new AsyncLocalStorage<{ submitted: boolean }>();

// A provider can signal a token cutoff even with syntactically complete
// arguments. Keep the usual length/usage accounting, but never dispatch
// or persist the rejected batch (including opaque provider replay data).
// Wrap only the parent chat, without modifying the shared provider client.
export function safeChatTransport(
  transport: ModelTransport,
  recovery: ChatRecovery,
): ModelTransport {
  const { verification } = recovery;
  return {
    async complete(request) {
      if (recovery.correction?.failure)
        throw new ContinuationDenied(recovery.correction.failure, false);
      let response;
      recovery.correction?.started();
      try {
        const advised = recovery.effectAdvice.forRequest(request);
        response = await mainRequest.run({ submitted: false }, () => transport.complete(advised));
      } catch (error) {
        recovery.correction?.interrupted(request.signal.aborted);
        throw chatProviderFailure(error, request.signal, recovery.protectingRequest);
      }
      // Só respostas do modelo principal, inclusive resumo pelo mesmo modelo.
      // As chamadas do título e as tentativas HTTP internas não passam aqui.
      if (response.usage !== null) recovery.measuredResponse();
      recovery.correction?.response(response);
      if (verification?.kind === "file") verification.observeResponse(response);
      if (response.finishReason !== "length" || response.toolCalls.length === 0) {
        verification?.batch(response.toolCalls.filter((call) => !localQueries.has(call.name)));
        return response;
      }
      return {
        finishReason: "length",
        usage: response.usage,
        content: null,
        reasoning: null,
        providerData: null,
        toolCalls: [],
      };
    },
    close: transport.close.bind(transport),
  };
}

export class ChatRecovery {
  private connection?: StateConnection;
  private session = "";
  private lease?: ChatEffects;
  private rootIdentity?: string;
  private pending: string | null = null;
  private receipt: string | null = null;
  private continuation: ChatIntentState = { status: "absent" };
  private linkedWorkflow: string | null = null;
  private writeReserved = false;
  private accepting = true;
  private readonly active = new Set<Promise<string>>();
  readonly effectAdvice = new ChatEffectAdvice();
  private effects = 0;
  private apiCalls = 0;
  private measuredCalls = 0;
  private signals = deliverySignals([]);
  private retentionFailure?: (message: string) => Result;
  verification?: Verification | CompositeVerification;
  correction?: ChatCorrection;
  private incomplete = false;
  readonly shutdown: CommandShutdown;
  activity: ActivityHost | undefined;

  constructor(private readonly options: ChatCommandOptions) {
    this.shutdown = new CommandShutdown(options.publicErrors);
  }

  get canDispatch(): boolean {
    return this.accepting && !this.correction?.failure && (this.verification?.canDispatch ?? true);
  }
  get reconciling(): boolean {
    return this.receipt !== null;
  }
  get sessionId(): string {
    return this.session;
  }
  get protectingRequest(): boolean {
    return this.verification?.kind === "obligations" || this.writeReserved || this.restoringRequest;
  }
  private get requiresReread(): boolean {
    return this.verification?.kind !== "command" && this.verification?.requiresReread === true;
  }
  private get restoringRequest(): boolean {
    return this.continuation.status === "pending";
  }

  measuredResponse(): void {
    this.measuredCalls++;
  }

  requestStarted(calls: number, usage: Usage | null, tools: readonly ExecutedToolCall[]): void {
    try {
      this.checkContinuation();
    } catch (error) {
      throw new VerificationFailure(fault(error), this.session, calls, usage, [...tools]);
    }
    if (this.correction?.failure)
      throw new VerificationFailure(this.correction.failure, this.session, calls, usage, [
        ...tools,
      ]);
    this.apiCalls++;
    this.effectAdvice.prepare(this.effects);
  }

  // One logical call can issue several HTTP requests (retry/backoff or
  // stream_options fallback). Revalidate synchronously on every attempt,
  // after the client's wait and immediately before entering the native port.
  http(): ChatHttpPort {
    const native: ChatHttpPort = new NativeChatHttpPort();
    return {
      post: (request, trackCleanup) => {
        const call = mainRequest.getStore();
        try {
          this.checkContinuation();
        } catch (error) {
          throw new ContinuationDenied(fault(error), call?.submitted === true);
        }
        if (call?.submitted && this.correction?.active) {
          this.correction.interrupted(false);
          throw new ContinuationDenied("CHAT_VERIFY_CORRECTION_TRANSPORT", true);
        }
        if (call) call.submitted = true;
        return native.post(request, trackCleanup);
      },
      close: () => native.close?.(),
    };
  }

  open(session: string): StateConnection {
    this.session = session;
    const connection = (this.connection = openStateForEnvironment(this.options.environment));
    const lease = new ChatEffects(connection.database, session);
    const short = isShortContinuation(this.options.input);
    const resumed = this.options.flags.has("--session");
    const guarded = this.verification && resumed;
    if (this.verification?.kind !== "command")
      this.rootIdentity = chatWriteRoot(this.options.cwd).rootIdentity;
    const scope =
      this.verification && this.verification.kind !== "command"
        ? digest(JSON.stringify([this.rootIdentity, this.verification.contractDigest]))
        : undefined;
    const row = lease.claim(
      short ? (guarded ? "verified-short" : "short") : "new",
      scope,
      short && resumed && !guarded
        ? () =>
            (this.linkedWorkflow = requireUnverifiedContext(
              connection.database,
              session,
              this.options.home,
              !this.options.flags.has("--no-tools"),
            ))
        : undefined,
    );
    this.lease = lease;
    this.pending = row.pending;
    this.receipt = row.receipt;
    if (this.pending !== null) {
      const file = verifiedFile(this.receipt);
      this.continuation = this.checkedIntent(lease, this.pending);
      // The marker survives private expiry. A legacy or expired receipt
      // cannot supply a missing link to this request and its obligations.
      if (
        this.requiresReread !== (file.reread === true) ||
        (this.requiresReread && !this.restoringRequest)
      )
        throw new Error("CHAT_VERIFY_RECOVERY_MISMATCH");
      if (this.verification?.kind === "obligations") {
        if (this.continuation.status !== "pending")
          throw new Error("CHAT_VERIFY_RECOVERY_MISMATCH");
        this.verification.reconcile(this.continuation.intent, file, this.options.input);
      } else if (file.compound) {
        throw new Error("CHAT_VERIFY_RECOVERY_MISMATCH");
      } else if (this.verification) {
        if (this.verification.kind === "command") throw new Error("CHAT_VERIFY_RECOVERY_MISMATCH");
        this.verification.record(file, "reconciled");
        if (this.verification.checkFile()) throw new Error("CHAT_VERIFY_RECOVERY_MISMATCH");
      }
    }
    this.activity = openActivityHost(this.connection, this.options.environment);
    return this.connection;
  }

  private checkedIntent(lease: ChatEffects, id: string): ChatIntentState {
    const state = lease.readIntent(
      id,
      this.verification?.kind === "obligations" ? this.verification.expectedReceipt : undefined,
    );
    if (state.status !== "pending") return state;
    const { intent } = state;
    const { root, rootIdentity } = chatWriteRoot(this.options.cwd);
    if (
      root !== intent.root ||
      rootIdentity !== intent.rootIdentity ||
      rootIdentity !== this.rootIdentity ||
      this.verification?.kind === "command" ||
      this.requiresReread !== (intent.obligations[1] === "read_file") ||
      intent.contractDigest !== (this.verification?.contractDigest ?? null)
    )
      throw new Error("CHAT_VERIFY_RECOVERY_MISMATCH");
    return state;
  }

  // Compaction and earlier calls can take time. Never forward a stale copy
  // of the request after a takeover, an expiry or a change of context.
  private checkContinuation(): void {
    if (!this.restoringRequest) return;
    if (!this.lease || !this.pending) throw new Error("CHAT_EFFECT_CLOSED");
    const current = this.checkedIntent(this.lease, this.pending);
    if (current.status !== "pending" || !isDeepStrictEqual(current, this.continuation))
      throw new Error("CHAT_EFFECT_INTENT_INVALID");
    const source = this.options.flags.get("--verify");
    if (this.verification?.kind === "obligations") this.verification.assertCurrent();
    else if (typeof source === "string") {
      const contract = loadVerification(this.options.cwd, source);
      if (contract.kind !== "file" || contract.contractDigest !== current.intent.contractDigest)
        throw new Error("CHAT_VERIFY_RECOVERY_MISMATCH");
    }
    if (this.reconciling) verifiedFile(this.receipt);
  }

  repository(sessions: SessionRepository): SqliteConversationRepository {
    const lease = this.lease;
    if (!lease) throw new Error("CHAT_EFFECT_CLOSED");
    const repository = new ProtectedRepository(
      sessions,
      () => this.measuredCalls,
      (write) => {
        lease.commitUsage(this.pending, write);
      },
      (commit, write) => {
        // Em length, o runtime pula checkTurn. Preserve só o uso, sem confirmar avisos.
        if (
          (this.requiresReread ||
            this.verification?.kind === "obligations" ||
            this.correction?.active) &&
          commit.assistant.finish_reason === "length"
        )
          throw new RereadCutoff(commit);
        // Confira o destino antes do histórico e de novo após o encerramento.
        try {
          if (this.restoringRequest) this.checkContinuation();
          else if (this.reconciling) verifiedFile(this.receipt);
        } catch (error) {
          throw new RejectedCommit(commit, fault(error));
        }
        // O incremento isolado não consome a reserva nem os avisos da entrega composta.
        if (
          this.verification?.kind === "obligations" &&
          this.verification.result().status !== "validated"
        ) {
          this.incomplete = true;
          const { usage, sessionId, cost, apiCalls } = commit;
          if (usage) repository.commitUsage({ sessionId, usage, cost, apiCalls });
          return;
        }
        try {
          lease.commit(this.pending, write);
        } catch (error) {
          throw new PersistenceFailure(commit, fault(error));
        }
      },
    );
    return repository;
  }

  // Falhas e recusas anteriores à persistência. O runtime já contabiliza
  // o limite de iterações, chamadas incompletas e cortes gravados no histórico.
  rejectedUsage(error: unknown, pricing: Parameters<typeof estimateCost>[1]): UsageCommit | null {
    if (error instanceof RejectedCommit) return error.measured;
    if (!isInterruptedResponse(error) && !isFinalHttpTurnFailure(error)) {
      if (!this.verification && !this.reconciling) return null;
      // Um veto entre tentativas HTTP vem embrulhado pelo runtime. Um texto
      // idêntico do provedor não é prova de que a guarda local barrou o reenvio.
      if (!(
        error instanceof VerificationFailure ||
        error instanceof ToolDispatchFailedError ||
        (error instanceof ConversationCancelledError && ContinuationDenied.is(error.veto)) ||
        (error instanceof ConversationTurnFailedError && ContinuationDenied.is(error.cause))
      ))
        return null;
    }
    const usage =
      error instanceof ConversationCancelledError ? error.measuredUsage : error.usageTotal;
    return (
      usage && {
        sessionId: this.session,
        usage,
        cost: estimateCost(usage, pricing),
        apiCalls: error.apiCalls,
      }
    );
  }

  recordRejectedUsage(
    repository: SqliteConversationRepository,
    commit: UsageCommit,
    failed: (message: string) => Result,
    error: unknown,
  ) {
    // Preserve o uso no JSON até se perdermos a posse ao liberar a sessão.
    const diagnostic =
      isFinalHttpTurnFailure(error) ||
      (error instanceof ConversationTurnFailedError && ContinuationDenied.is(error.cause))
        ? formatProviderFailureMessage(error)
        : null;
    this.retentionFailure = (message) => {
      const result = failed(message);
      if (!diagnostic || diagnostic === message) return result;
      return { ...result, stderr: result.stderr + "error: " + diagnostic + "\n" };
    };
    if (error instanceof PersistenceFailure) return null;
    repository.commitUsage(commit);
    return repository.summary(this.session);
  }

  canRetainRequest(failure: VerificationFailure): boolean {
    return (
      this.pending === null &&
      !this.reconciling &&
      this.verification?.kind === "file" &&
      this.verification.canRetainRequest(failure)
    );
  }

  // Após o encerramento, o pedido, a prova de retomada e o uso formam
  // uma única gravação. Uma falha em qualquer etapa desfaz as três.
  retainRequest(
    sessions: SessionRepository,
    measured: UsageCommit | null,
    failed: (message: string) => Result,
  ) {
    this.retentionFailure = failed;
    if (!this.lease) throw new Error("CHAT_EFFECT_CLOSED");
    this.lease.commit(null, () => {
      try {
        sessions.recordMessages(
          this.session,
          [{ role: "user", content: this.options.input }],
          measured && usageIncrement({ ...measured, measuredCalls: this.measuredCalls }),
        );
      } catch {
        throw new Error("CHAT_EFFECT_STATE_ERROR");
      }
    });
    return measured && sessions.usage(this.session);
  }

  renderNotices(rows: readonly SessionNotice[]) {
    return this.verification?.kind === "obligations"
      ? this.verification.notices.render(rows)
      : rows;
  }

  notices(port: TurnNoticesPort): TurnNoticesPort {
    const ack = (token: Parameters<TurnNoticesPort["ack"]>[0]) => {
      if (!this.incomplete) port.ack(token);
    };
    const verifier = this.verification;
    const publishFailure: TurnNoticesPort["publishFailure"] =
      verifier?.kind === "obligations"
        ? (session, code, cause) => {
            verifier.notices.publish(port, session, code, cause);
          }
        : port.publishFailure.bind(port);
    if (!this.reconciling && verifier?.kind === "obligations")
      return { claim: port.claim.bind(port), publishFailure, ack };
    if (!this.reconciling && !this.linkedWorkflow && !verifier) return port;
    const prefix = this.requiresReread
      ? "After the confirmed write, use read_file on the requested destination in a separate, later call before answering. "
      : "";
    const kind = verifier?.kind;
    const limit =
      !this.reconciling && !this.linkedWorkflow && (kind === "file" || kind === "command")
        ? verifier?.declaredEffectLimit
        : undefined;
    if (limit !== undefined) {
      const text = prefix + (kind === "command" ? limitedCommandAdvice : limitedFileAdvice);
      const claim = this.effectAdvice.claim(port, this.options.input, text, limit);
      return { claim, publishFailure, ack };
    }
    const base = this.reconciling
      ? continuationAdvice(this.continuation, this.options.input)
      : this.linkedWorkflow
        ? workflowAdvice(this.linkedWorkflow)
        : kind === "command"
          ? commandDeliveryAdvice
          : fileDeliveryAdvice;
    return { claim: claimWithAdvice(port, prefix + base), publishFailure, ack };
  }

  extra(success = false, calls?: readonly ExecutedToolCall[]): AuxEnvelopeExtra {
    // Preserve the measured counts even if releasing the lease later fails.
    if (calls) this.signals = deliverySignals(calls);
    const decision = this.correction?.decision;
    const extra: AuxEnvelopeExtra = {
      deliverySignals: this.signals,
      ...(decision && (success || decision.decision === "stop") ? { correction: decision } : {}),
      ...(this.verification?.extra(success) ??
        (this.options.flags.has("--verify") ? { delivery: { status: "failed" } } : {})),
    };
    if (!this.pending) return extra;
    if (success && !this.deliveryError(extra))
      return this.reconciling ? { ...extra, recovery: { status: "reconciled" } } : extra;
    return { ...extra, recovery: { status: "pending", id: this.pending } };
  }

  fileOptions(name: string, args: ToolArguments) {
    const verify = this.verification;
    if (name !== "write_file" || !verify) return {};
    if (verify.kind === "command") {
      const destination = verify.editDestination(args);
      return destination ? { checkedDestination: destination } : {};
    }
    return {
      checkedDestination: verify.kind === "file" ? verify.destination : verify.destination(args),
    };
  }

  deliveryError(extra: AuxEnvelopeExtra) {
    if (this.verification?.kind !== "obligations") return null;
    return this.incomplete || extra.delivery?.status !== "validated"
      ? "CHAT_VERIFY_INCOMPLETE"
      : null;
  }

  dispatch(name: string, args: ToolArguments, run: () => Promise<string>): Promise<string> {
    if (!this.accepting) return Promise.reject(new Error("CHAT_EFFECT_CLOSED"));
    const ended =
      this.verification?.kind === "obligations" ? this.verification.notices.start() : undefined;
    const task = this.guarded(name, args, run);
    this.active.add(task);
    return task.finally(() => {
      ended?.();
      this.active.delete(task);
    });
  }

  private veto(name: string, args: ToolArguments) {
    if (name === "write_file" && this.verification?.kind === "obligations" && this.lease) {
      this.verification.veto(this.lease, this.options.cwd, args);
      if (this.reconciling) this.receipt = this.verification.expectedReceipt ?? null;
    }
  }

  private async guarded(
    name: string,
    args: ToolArguments,
    run: () => Promise<string>,
  ): Promise<string> {
    try {
      if (this.reconciling) {
        const file = verifiedFile(this.receipt);
        if (name === "write_file" && repeats(file, this.options.cwd, args)) {
          return toolResult(undefined, { suppressed: true, verified: true });
        }
        if (name !== "read_file" || !sameTarget(file, this.options.cwd, args)) {
          this.veto(name, args);
          throw new Error("CHAT_EFFECT_READ_ONLY");
        }
        const read = await run();
        const envelope = JSON.parse(read) as Record<string, unknown>;
        if (envelope.ok !== true || envelope.truncated === true)
          throw new Error("CHAT_EFFECT_READ_FAILED");
        if (this.verification?.kind !== "command") this.verification?.observeRead(args, read);
        return read;
      }
      if (localQueries.has(name)) {
        if (name === "read_file" && this.verification?.kind === "file")
          this.verification.observeInputs();
        const result = await run();
        if (name === "read_file" && this.verification?.kind !== "command")
          this.verification?.observeRead(args, result);
        return result;
      }
      const rejection = this.verification?.beforeEffect(name, args);
      if (rejection) {
        this.veto(name, args);
        return rejection;
      }
      if (this.correction && !this.correction.mayReserve())
        return toolError("CHAT_CORRECTION_STOPPED");
      if (!this.lease) throw new Error("CHAT_EFFECT_CLOSED");
      const verification = this.verification;
      const compound = verification?.kind === "obligations" ? verification : null;
      const id = this.pending ?? compound?.id ?? randomUUID();
      let reservation: ChatIntentState | undefined;
      if (this.pending === null && name === "write_file" && verification?.kind !== "command") {
        const { cwd, input } = this.options;
        if (chatWriteRoot(cwd).rootIdentity !== this.rootIdentity)
          throw new Error("CHAT_EFFECT_ROOT_CHANGED");
        this.lease.reserveWrite(id, {
          cwd,
          request: input,
          contractDigest: verification?.contractDigest ?? null,
          obligations: this.requiresReread ? ["write_file", "read_file"] : ["write_file"],
        });
        this.pending = id;
        this.writeReserved = true;
        // Recheck the fence after the durable commit, before running the tool.
        const state = this.checkedIntent(this.lease, id);
        if (state.status !== "pending" || state.intent.request !== input)
          throw new Error("CHAT_EFFECT_INTENT_INVALID");
        if (compound) {
          compound.assertCurrent();
          reservation = state;
        } else if (this.requiresReread) {
          this.continuation = state;
          this.checkContinuation();
        }
      } else {
        if (!compound && this.requiresReread && name === "write_file")
          throw new Error("CHAT_EFFECT_UNCERTAIN");
        this.lease.reserve(id, this.pending);
        compound?.forgetWrite();
        this.pending = id;
      }
      this.effects++;
      const result =
        verification && verification.kind !== "file"
          ? await verification.observe(name, args, run)
          : await run();
      if (
        (this.effects === 1 || verification?.kind === "file" || compound) &&
        name === "write_file"
      ) {
        const receipt = captureFile(this.options.cwd, args, result);
        // Prior opaque effects still prohibit automatic reconciliation.
        if (verification?.kind === "file") verification.record(receipt, "write_file");
        compound?.record(args, receipt);
        if (receipt && this.effects === 1) {
          const marker = this.requiresReread ? { ...receipt, reread: true as const } : receipt;
          if (compound) {
            const current = this.checkedIntent(this.lease, id);
            if (current.status !== "pending" || !isDeepStrictEqual(current, reservation))
              throw new Error("CHAT_EFFECT_INTENT_INVALID");
            compound.persist(this.lease, current.intent, marker);
          } else this.lease.record(id, JSON.stringify(marker));
        }
      }
      return result;
    } catch (error) {
      this.accepting = false;
      const reason = fault(error);
      if (this.pending) this.correction?.signal("uncertain-effect");
      throw new ConversationError(reason, reason, {
        sessionId: this.session,
        apiCalls: this.apiCalls,
        cause: error,
      });
    }
  }

  private acknowledge(): Result {
    const session = this.options.flags.get("--session");
    const id = this.options.flags.get("--ack-effects");
    if (typeof session !== "string" || !session || typeof id !== "string")
      throw new Error("CHAT_EFFECT_SESSION_REQUIRED");
    this.session = session;
    this.connection = openStateForEnvironment(this.options.environment);
    new ChatEffects(this.connection.database, session).acknowledge(id);
    const output = "Operator acknowledged prior effects. No chat turn or tool ran.";
    return {
      code: 0,
      stderr: "",
      stdout: this.options.flags.has("--json")
        ? JSON.stringify({
            session_id: session,
            completed: false,
            error: null,
            output,
            tool_calls: [],
            api_calls: 0,
            recovery: { status: "acknowledged" },
          }) + "\n"
        : output + "\n",
    };
  }

  private async prepare(turn: Turn): Promise<Result | (() => Result)> {
    const source = this.options.flags.get("--verify");
    if (source !== undefined) {
      if (this.options.flags.has("--ack-effects")) throw new Error("CHAT_VERIFY_ACK_CONFLICT");
      if (typeof source !== "string") throw new Error("CHAT_VERIFY_INVALID_CONTRACT");
      const verification = loadChatVerification(this.options.cwd, source, this.options.input);
      this.verification = verification;
      if (verification.kind !== "obligations") {
        const iterations = this.options.flags.get("--max-iterations");
        this.correction = verification.correction = new ChatCorrection(
          () => ({
            proposals: verification.kind === "file" ? verification.proposalCount : 0,
            effects: this.effects,
          }),
          {
            proposals: 3,
            calls: Math.max(1, Math.ceil(Number(iterations ?? 128))),
            effects: verification.effectLimit,
            elapsedMs: Number.MAX_SAFE_INTEGER,
            tokens: null,
            costMicros: null,
          },
        );
      }
    }
    if (this.options.flags.has("--ack-effects")) return this.acknowledge();
    return turn(this.options, this);
  }

  private async execute(turn: Turn): Promise<Result> {
    let success = false;
    this.shutdown.defer("pending", async () => {
      this.accepting = false;
      if (this.active.size) await Promise.allSettled(this.active);
    });
    this.shutdown.defer("release", () => this.lease?.release(success, this.pending));
    this.shutdown.defer("database", async () => {
      await this.activity?.close();
      this.connection?.close();
    });
    return this.shutdown.run(
      () => this.prepare(turn),
      (pending) => {
        const result = typeof pending === "function" ? pending() : pending;
        if (result.code === 0 && this.reconciling) verifiedFile(this.receipt);
        success = result.code === 0;
        return result;
      },
    );
  }

  async run(turn: Turn): Promise<Result> {
    let result: Result;
    try {
      result = await this.execute(turn);
    } catch (error) {
      // Keep initialization errors outside this guard on their normal path.
      if (
        !this.retentionFailure &&
        !this.options.flags.has("--ack-effects") &&
        !this.options.flags.has("--verify") &&
        (!this.session ||
          (this.lease && !this.pending && fault(error) === "CHAT_EFFECT_STATE_ERROR"))
      )
        throw error;
      const message =
        fault(this.shutdown.releaseFailure) === "CHAT_EFFECT_FENCE_LOST"
          ? "CHAT_EFFECT_FENCE_LOST"
          : fault(error);
      if (message === "CHAT_EFFECT_FENCE_LOST") this.pending = null;
      const refusal = formatRefusal(error, message, this.options.flags.has("--json"));
      result = this.retentionFailure?.(message) ?? {
        code: 1,
        stderr: refusal.stderr,
        stdout: errorEnvelope(
          {
            sessionId: this.session,
            model: null,
            prompt: this.options.input,
            error: message,
            apiCalls: this.apiCalls,
          },
          { ...this.extra(), sessionNotices: refusal.notices },
        ),
      };
    }
    if (this.shutdown.failed)
      result = { ...result, stderr: result.stderr + this.shutdown.diagnostic + "\n" };
    // Auth and provider initialization can return before opening the session.
    if (!this.lease && result.code === 2 && this.options.flags.has("--json")) {
      const failed = JSON.parse(result.stdout) as Record<string, unknown>;
      const output = { ...failed, delivery_status: "failed", delivery_signals: this.signals };
      return { ...result, stdout: JSON.stringify(output) + "\n" };
    }
    if (!this.options.flags.has("--json")) {
      const { failed_results, unassessed } = this.signals;
      let warning = "";
      if (failed_results) warning += `warning: tool failures observed: ${String(failed_results)}\n`;
      if (unassessed) warning += `warning: tool results not assessed: ${String(unassessed)}\n`;
      const correction = this.correction?.decision;
      if (result.code !== 0 && correction?.decision === "stop")
        warning += `correction: ${correction.reason} (${correction.action})\n`;
      if (warning) result = { ...result, stderr: result.stderr + warning };
    }
    if (result.code !== 0 && this.pending !== null) {
      const action = `--session ${this.session} --ack-effects ${this.pending}`;
      const hint = `Check effects before resuming. Only after resolving, use ${action} with a placeholder prompt.\n`;
      return { ...result, stderr: result.stderr + hint };
    }
    return result;
  }
}
