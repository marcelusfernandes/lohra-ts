import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { deliverySignals } from "../conversation/delivery-signals.js";
import { errorEnvelope, type AuxEnvelopeExtra } from "../conversation/envelope.js";
import {
  ConversationError,
  ConversationTurnFailedError,
  ToolDispatchFailedError,
} from "../conversation/errors.js";
import { isInterruptedResponse } from "../conversation/response-interruption.js";
import { SqliteConversationRepository } from "../conversation/sqlite-repository.js";
import type {
  ExecutedToolCall,
  ModelTransport,
  TurnCommit,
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
import {
  classifyProviderError,
  ProviderCallFailed,
  RateLimitError,
  ResponseTooLargeError,
  StreamAbortedError,
} from "../transports/errors.js";
import { toolResult } from "../tools/envelope.js";
import type { ToolArguments } from "../tools/types.js";
import {
  fileDeliveryAdvice,
  loadVerification,
  type Verification,
  VerificationFailure,
} from "./chat-verification.js";
import { loadChatVerification } from "./chat-obligations.js";
import type { CompositeVerification } from "./chat-composite.js";
import type { ChatCommandOptions } from "./chat.js";
import { captureFile, repeats, sameTarget, verifiedFile } from "./chat-recovery-file.js";

type Result = Readonly<{ code: number; stdout: string; stderr: string }>;
type Turn = (options: ChatCommandOptions, guard: ChatRecovery) => Promise<Result>;

function fault(error: unknown): string {
  if (
    error instanceof Error &&
    /^CHAT_(SESSION_BUSY|EFFECT_[A-Z_]+|VERIFY_[A-Z_]+)$/u.test(error.message)
  )
    return error.message;
  return "CHAT_EFFECT_STATE_ERROR";
}

// Audited local queries only. list_models can update the window cache;
// workflow_audit can flush a live audit trail. Unknown tools stay guarded.
const localQueries = new Set([
  "read_file",
  "skill_view",
  "session_search",
  "workflow_status",
  "workflow_list",
  "workflow_templates",
  "workflow_notices",
  "workflow_leaf_read",
]);

// A recusa acontece antes da escrita. Não leve o pedido nem as mensagens
// descartadas para o erro ou para o registro de consumo.
class RejectedCommit extends ConversationError {
  readonly measured: UsageCommit | null;

  constructor(
    { sessionId, usage, cost, apiCalls }: TurnCommit | UsageCommit,
    code: string,
    message = code,
  ) {
    super(code, message, { sessionId, apiCalls });
    this.measured = usage && { sessionId, usage, cost, apiCalls };
  }
}

export class RereadCutoff extends RejectedCommit {
  constructor(commit: TurnCommit) {
    super(commit, "CHAT_VERIFY_TRUNCATED", "response truncated at the token limit (length)");
  }
}

// A gravação já falhou. Preserve o consumo no JSON sem tentar gravá-lo de novo.
class PersistenceFailure extends RejectedCommit {}

class ProtectedRepository extends SqliteConversationRepository {
  constructor(
    sessions: SessionRepository,
    private readonly measuredCalls: () => number,
    private readonly protectUsage: (write: () => void) => void,
    private readonly protect: (commit: TurnCommit, write: () => void) => void,
  ) {
    super(sessions);
  }
  override commitTurn(commit: TurnCommit): void {
    this.protect(commit, () => {
      try {
        super.commitTurn({ ...commit, measuredCalls: this.measuredCalls() });
      } catch {
        // Um trigger pode incluir o pedido privado na mensagem.
        throw new Error("CHAT_EFFECT_STATE_ERROR");
      }
    });
  }
  override commitUsage(commit: UsageCommit): void {
    try {
      this.protectUsage(() => {
        super.commitUsage({ ...commit, measuredCalls: this.measuredCalls() });
      });
    } catch (error) {
      throw new PersistenceFailure(commit, fault(error));
    }
  }
}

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

// Keep local vetoes distinct from arbitrary text in a provider error.
class ContinuationDenied extends Error {
  constructor(error: unknown) {
    super(fault(error));
  }
}

// Only codes recognized by classifyProviderError, never a free-form value.
const diagnosticCodes = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "ETIMEDOUT",
  "insufficient_quota",
  "quota_exceeded",
  "rate_limit_exceeded",
  "usage_limit_reached",
]);

// The first failure after reserveWrite can itself become an operator notice
// on the next turn. Drop provider text before that notice is persisted.
function privateProviderFailure(error: unknown, signal: AbortSignal): Error {
  // Match ConversationRuntime.isAbortOf. A concurrent HTTP failure is still
  // a provider error, even when the signal has just been aborted.
  if (
    error instanceof ContinuationDenied ||
    error instanceof ResponseTooLargeError ||
    // This class replaces both message and payload with a fixed local hint.
    (error instanceof ProviderCallFailed && error.toolChoiceUnsupported) ||
    (signal.aborted &&
      error instanceof Error &&
      (error instanceof StreamAbortedError ||
        error.name === "AbortError" ||
        error.cause === signal.reason))
  )
    return error;
  // NativeChatHttpPort signals its own deadline with a fixed local error.
  // A remote 4xx with the same text still carries an untrusted HTTP payload.
  if (
    error instanceof Error &&
    !(error instanceof ProviderCallFailed) &&
    error.message === "REQUEST_TIMEOUT"
  )
    return new Error("REQUEST_TIMEOUT");
  const statusCode = error instanceof ProviderCallFailed ? error.statusCode : undefined;
  const kind = classifyProviderError(error) ?? "unknown";
  const code =
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    diagnosticCodes.has(error.code)
      ? error.code
      : undefined;
  const detail = [kind, statusCode ? "HTTP " + String(statusCode) : null, code]
    .filter(Boolean)
    .join(", ");
  const message = `CHAT_EFFECT_PROVIDER_FAILED (${detail})`;
  if (error instanceof RateLimitError) return new RateLimitError(message);
  // The notices port classifies HTTP and network faults on the cause.
  return Object.assign(new Error(message), { statusCode, code });
}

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
      let response;
      try {
        response = await transport.complete(request);
      } catch (error) {
        if (!recovery.protectingRequest) throw error;
        throw privateProviderFailure(error, request.signal);
      }
      // Só respostas do modelo principal, inclusive resumo pelo mesmo modelo.
      // As chamadas do título e as tentativas HTTP internas não passam aqui.
      if (response.usage !== null) recovery.measuredResponse();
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
  private writeReserved = false;
  private accepting = true;
  private readonly active = new Set<Promise<string>>();
  private effects = 0;
  private apiCalls = 0;
  private measuredCalls = 0;
  private signals = deliverySignals([]);
  private retentionFailure?: (message: string) => Result;
  verification?: Verification | CompositeVerification;
  private incomplete = false;

  constructor(private readonly options: ChatCommandOptions) {}

  get canDispatch(): boolean {
    return this.accepting && (this.verification?.canDispatch ?? true);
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
    this.apiCalls++;
  }

  // One logical call can issue several HTTP requests (retry/backoff or
  // stream_options fallback). Revalidate synchronously on every attempt,
  // after the client's wait and immediately before entering the native port.
  http(): ChatHttpPort {
    const native: ChatHttpPort = new NativeChatHttpPort();
    return {
      post: (request) => {
        try {
          this.checkContinuation();
        } catch (error) {
          throw new ContinuationDenied(error);
        }
        return native.post(request);
      },
      close: () => native.close?.(),
    };
  }

  open(session: string): StateConnection {
    this.session = session;
    this.connection = openStateForEnvironment(this.options.environment);
    const lease = new ChatEffects(this.connection.database, session);
    const row = lease.claim();
    this.lease = lease;
    this.pending = row.pending;
    this.receipt = row.receipt;
    if (this.verification?.kind !== "command")
      this.rootIdentity = chatWriteRoot(this.options.cwd).rootIdentity;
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
    return this.connection;
  }

  // Legacy receipts and committed/expired markers retain only the existing
  // read-only reconciliation. A live request also pins the contract (including
  // its absence) and the physical directory, never just its spelling.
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
        // The shared runtime commits partial text without calling checkTurn on
        // length. Refuse the commit (and notice ack) while retaining its usage.
        if (
          (this.requiresReread || this.verification?.kind === "obligations") &&
          commit.assistant.finish_reason === "length"
        )
          throw new RereadCutoff(commit);
        // Do not let a stale final response enter history if the destination
        // changed during inference. Verify again after shutdown, before release.
        try {
          if (this.restoringRequest) this.checkContinuation();
          else if (this.reconciling) verifiedFile(this.receipt);
        } catch (error) {
          throw new RejectedCommit(commit, fault(error));
        }
        // A entrega composta incompleta preserva a reserva e os avisos.
        // O próprio repositório protege o incremento isolado sob posse.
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

  // Só as recusas locais anteriores à persistência. O runtime já contabiliza
  // o limite de iterações, chamadas incompletas e cortes gravados no histórico.
  rejectedUsage(error: unknown, pricing: Parameters<typeof estimateCost>[1]): UsageCommit | null {
    if (error instanceof RejectedCommit) return error.measured;
    if (!isInterruptedResponse(error)) {
      if (!this.verification && !this.reconciling) return null;
      // Um veto entre tentativas HTTP vem embrulhado pelo runtime. Um texto
      // idêntico do provedor não é prova de que a guarda local barrou o reenvio.
      if (!(
        error instanceof VerificationFailure ||
        error instanceof ToolDispatchFailedError ||
        (error instanceof ConversationTurnFailedError && error.cause instanceof ContinuationDenied)
      ))
        return null;
    }
    const usage = error.usageTotal;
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
    // The caller's error envelope must retain the measured total even on a
    // failed increment, including a fence lost before release.
    this.retentionFailure = failed;
    if (error instanceof PersistenceFailure) return null;
    repository.commitUsage(commit);
    return repository.summary(this.session);
  }

  // Run only after shutdown, before releasing the fence. The runtime has
  // already rejected the turn and published its notice without acking any.
  finishRejected(
    sessions: SessionRepository,
    failure: VerificationFailure,
    signal: AbortSignal,
    failed: (message: string) => Result,
  ): Result {
    if (
      this.pending !== null ||
      this.reconciling ||
      this.verification?.kind !== "file" ||
      !this.verification.canRetainRequest(failure)
    )
      return failed(failure.message);
    if (signal.aborted) return failed("conversation cancelled");

    // A failed write or a lost fence (even at release) must still report
    // this turn's measured usage, completed tools and verification receipt.
    this.retentionFailure = failed;
    if (!this.lease) throw new Error("CHAT_EFFECT_CLOSED");
    this.lease.commit(null, () => {
      sessions.appendMessage(this.session, { role: "user", content: this.options.input });
    });
    return failed(failure.message);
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
    if (!this.reconciling && this.verification?.kind !== "file") return port;
    const base = this.reconciling
      ? continuationAdvice(this.continuation, this.options.input)
      : fileDeliveryAdvice;
    const advice = this.requiresReread
      ? "After the confirmed write, use read_file on the requested destination in a separate, later call before answering. " +
        base
      : base;
    return {
      claim(sessionId) {
        const claim = port.claim(sessionId);
        return { ...claim, overlay: [claim.overlay, advice].filter(Boolean).join("\n\n") };
      },
      publishFailure,
      ack,
    };
  }

  extra(success = false, calls?: readonly ExecutedToolCall[]): AuxEnvelopeExtra {
    // Preserve the measured counts even if releasing the lease later fails.
    if (calls) this.signals = deliverySignals(calls);
    const extra: AuxEnvelopeExtra = {
      deliverySignals: this.signals,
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
    if (name !== "write_file" || !verify || verify.kind === "command") return {};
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

  private async execute(turn: Turn): Promise<Result> {
    let success = false;
    try {
      const source = this.options.flags.get("--verify");
      if (source !== undefined) {
        if (this.options.flags.has("--ack-effects")) throw new Error("CHAT_VERIFY_ACK_CONFLICT");
        if (typeof source !== "string") throw new Error("CHAT_VERIFY_INVALID_CONTRACT");
        this.verification = loadChatVerification(this.options.cwd, source, this.options.input);
      }
      if (this.options.flags.has("--ack-effects")) return this.acknowledge();
      const result = await turn(this.options, this);
      if (result.code === 0 && this.reconciling) verifiedFile(this.receipt);
      success = result.code === 0;
      return result;
    } finally {
      // Parallel dispatch rejects on the first error. Do not relinquish
      // ownership until every operation already admitted has settled.
      this.accepting = false;
      if (this.active.size) await Promise.allSettled(this.active);
      try {
        this.lease?.release(success, this.pending);
      } finally {
        this.connection?.close();
      }
    }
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
      const message = fault(error);
      if (message === "CHAT_EFFECT_FENCE_LOST") this.pending = null;
      result = this.retentionFailure?.(message) ?? {
        code: 1,
        stderr: "error: " + message + "\n",
        stdout: errorEnvelope(
          {
            sessionId: this.session,
            model: null,
            prompt: this.options.input,
            error: message,
            apiCalls: this.apiCalls,
          },
          this.extra(),
        ),
      };
    }
    // Auth and provider initialization can return before opening the session.
    if (!this.lease && result.code === 2 && this.options.flags.has("--json")) {
      const failed = JSON.parse(result.stdout) as Record<string, unknown>;
      return {
        ...result,
        stdout:
          JSON.stringify({ ...failed, delivery_status: "failed", delivery_signals: this.signals }) +
          "\n",
      };
    }
    if (!this.options.flags.has("--json")) {
      const { failed_results, unassessed } = this.signals;
      const warning =
        (failed_results
          ? "warning: tool failures observed: " + String(failed_results) + "\n"
          : "") +
        (unassessed ? "warning: tool results not assessed: " + String(unassessed) + "\n" : "");
      if (warning) result = { ...result, stderr: result.stderr + warning };
    }
    if (result.code !== 0 && this.pending !== null) {
      return {
        ...result,
        stderr:
          result.stderr +
          "Check effects before resuming. Only after resolving, use --session " +
          this.session +
          " --ack-effects " +
          this.pending +
          " with a placeholder prompt.\n",
      };
    }
    return result;
  }
}
