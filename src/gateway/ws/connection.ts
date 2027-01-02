import type { Socket } from "node:net";
import type { IncomingMessage } from "node:http";

import { WebSocketServer, type WebSocket } from "ws";

import { ConversationRuntime, type ConversationRuntimeOptions } from "../../conversation/index.js";
import { curateSession, runWithLearnSession } from "../../learn/index.js";
import type {
  ConversationRepository,
  ConversationRuntimeEvent,
  ModelTransport,
  TurnNoticesPort,
} from "../../conversation/types.js";
import { getProviderProfileIncludingCodex } from "../../providers/index.js";
import type { ToolDefinition } from "../../tools/types.js";
import { timingSafeTokenEqual } from "../auth.js";
import { logGatewayFailure } from "../failure-log.js";
import type { ParsedRequestHead } from "../http/request-parser.js";
import type { UpgradeHandler } from "../http/server.js";
import type { GatewaySessionRegistry } from "../session-service.js";
import type { ActivityHost } from "../../watch/host-integration.js";
import { GatewayEventingToolDispatcher, driveGatewayTurn } from "../turn.js";
import { dispatchSyncRpc, type SessionDefaults } from "../rpc/dispatch.js";
import {
  decodeJsonRpcFrame,
  encodeGatewayEventFrame,
  encodeJsonRpcFrame,
  type JsonRpcId,
} from "../rpc/frame.js";

const WS_PATH = "/api/ws";

// Documented-and-absent / internal WS endpoints (T12 baseline L3/L22): all
// 403 Forbidden at the HTTP level, WITHOUT checking auth at all -- an
// unauthenticated route-enumeration surface, reproduced deliberately.
const FORBIDDEN_WS_PATHS: ReadonlySet<string> = new Set([
  "/api/websocket",
  "/api/ws/",
  "/api/pty",
  "/api/pub",
  "/api/events",
]);

function splitPathAndQuery(rawPath: string): { readonly path: string; readonly query: string } {
  const index = rawPath.indexOf("?");
  return index < 0
    ? { path: rawPath, query: "" }
    : { path: rawPath.slice(0, index), query: rawPath.slice(index + 1) };
}

// Query token multiplicity: the LAST value wins (opposite of the REST
// header, where the first duplicate wins) -- assertion 20.
function lastQueryToken(query: string): string | null {
  const params = new URLSearchParams(query);
  const values = params.getAll("token");
  return values.length === 0 ? null : (values[values.length - 1] as string);
}

function write403(socket: Socket): void {
  socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
}

// Issue #287 (revisor round 2 of PR #284): a bare `getProviderProfile
// (deps.provider)` used to return null for the Codex subscription route
// (`dashboard.ts` passed the string literal "codex", which is not a
// registered provider alias, and even the real name "openai-codex" isn't
// registered either -- CODEX_PROVIDER is deliberately absent from the
// registry, see its own comment in src/providers/registry.ts) --
// `maxTokens` silently fell back to `null`/0 and the compaction preflight's
// reserved-output budget for the Codex route was wrong.
// `getProviderProfileIncludingCodex` resolves it by its real name. Exported
// (not just inlined) so this resolution can be pinned directly, without a
// full subscription-mode dashboard harness.
export function resolveGatewayMaxTokens(provider: string): number | null {
  return getProviderProfileIncludingCodex(provider)?.defaultMaxTokens ?? null;
}

// Mirrors encodeGatewayEventFrame's exact wire shape (../rpc/frame.ts) for
// the two compaction event types ConversationRuntimeEvent emits (issue
// #287) that a production caller never forwarded before. `GatewayEventName`
// there is a closed string-literal union `frame.ts` isn't in this issue's
// `Files` to widen -- this is the minimal way to reach the identical frame
// shape without touching a caller that has no reason to know these two
// event types exist.
function encodeCompactionEventFrame(
  type: "session.compacted" | "compaction.unsupported",
  sessionId: string,
  payload: object,
): string {
  return encodeJsonRpcFrame({
    jsonrpc: "2.0",
    method: "event",
    params: { type, session_id: sessionId, payload },
  });
}

export interface GatewayAuthConfig {
  readonly authRequired: boolean;
  readonly expectedToken: string;
}

function isAuthorized(query: string, auth: GatewayAuthConfig): boolean {
  if (!auth.authRequired) return true;
  const presented = lastQueryToken(query);
  if (presented === null) return false;
  return timingSafeTokenEqual(presented, auth.expectedToken);
}

export interface GatewayWsDeps {
  readonly shutdownSignal?: AbortSignal;
  readonly registry: GatewaySessionRegistry;
  readonly auth: GatewayAuthConfig;
  readonly sessionDefaults: SessionDefaults;
  readonly toolNames: readonly string[];
  readonly toolDefinitions: readonly ToolDefinition[];
  readonly home: string;
  readonly provider: string;
  readonly openRouterTrace?: boolean;
  readonly createModelTransport: () => ModelTransport;
  readonly createConversationRepository: () => ConversationRepository;
  readonly dispatchTool: (name: string, argumentsJson: string, call?: object) => Promise<string>;
  readonly activity?: ActivityHost | undefined;
  /** Issue #608 (AC4, épico #575): the operator-notices overlay (#589),
   * absent from every gateway turn before this — `dashboard.ts`'s own cron
   * job runtime already had it. Optional, same convention as
   * `ConversationRuntimeOptions.notices` itself: absent means byte-identical
   * to every pre-#608 gateway turn. Issue #651 fiada `dashboard.ts` (the
   * only production caller of `createGatewayUpgradeHandler`): every real WS
   * turn now populates this the same way the cron job runtime always did. */
  readonly notices?: TurnNoticesPort;
  /** Issue #587 (AC1) wired `summarize` into the cron job runtime's
   * `ConversationRuntime`; the interactive gateway WS path built its own
   * runtime per turn and stayed outside that issue's `Files`
   * (`docs/context-compaction.md` tracked it as a follow-up, not a silent
   * drop). Issue #651 wires it here too: optional, same convention as
   * `notices` above — absent (no `defaultAuxModel` on the resolved provider
   * profile) means byte-identical to every pre-#651 gateway turn; present,
   * `dashboard.ts` passes the same `AuxClient.summarizer()` the cron job
   * runtime already used. */
  readonly summarize?: ConversationRuntimeOptions["summarize"];
}

interface ActiveWsDeps extends GatewayWsDeps {
  readonly rethrow: (error: unknown) => never;
}

function fakeIncomingMessage(head: ParsedRequestHead): IncomingMessage {
  const headers: Record<string, string> = {};
  for (const [name, value] of head.headers) headers[name.toLowerCase()] = value;
  return { headers, method: head.method, url: head.path } as unknown as IncomingMessage;
}

// prompt.submit is the one RPC that streams a whole turn's worth of events
// instead of a single result -- everything else in dispatchSyncRpc answers
// in one shot. Handled separately here because it needs the socket (to
// stream message.start/tool.*/message.delta/message.complete) and the
// per-turn wiring (fresh transport + runtime + tool dispatcher) that a pure
// sync dispatcher has no business owning.
async function handlePromptSubmit(
  ws: WebSocket,
  rpcId: JsonRpcId,
  params: Readonly<Record<string, unknown>>,
  deps: ActiveWsDeps,
  shutdown: AbortSignal,
): Promise<void> {
  const sessionId = typeof params.session_id === "string" ? params.session_id : undefined;
  if (sessionId === undefined) {
    ws.send(
      encodeJsonRpcFrame({
        jsonrpc: "2.0",
        id: rpcId,
        error: { code: -32602, message: "unknown session_id" },
      }),
    );
    return;
  }
  const rejection = deps.registry.promptSubmissionRejection(sessionId);
  if (rejection !== null) {
    if (rejection === "subsession") {
      logGatewayFailure(deps.home, {
        kind: "security",
        cause: "SUBSESSION_PRIVILEGE_PROMOTION_DENIED",
        sessionId,
      });
    }
    ws.send(
      encodeJsonRpcFrame({
        jsonrpc: "2.0",
        id: rpcId,
        error: {
          code: -32602,
          message:
            rejection === "subsession"
              ? "subsession cannot be promoted to a gateway session"
              : "unknown session_id",
        },
      }),
    );
    return;
  }

  if (deps.registry.isBusy(sessionId)) {
    ws.send(
      encodeJsonRpcFrame({
        jsonrpc: "2.0",
        id: rpcId,
        error: { code: 4009, message: "session busy" },
      }),
    );
    return;
  }

  // Idle interrupt latch (L16): a session.interrupt on an idle session
  // consumes here -- the following prompt.submit completes with zero
  // upstream calls and nothing persisted, before ever touching the runtime.
  if (deps.registry.consumeInterruptLatch(sessionId)) {
    ws.send(encodeJsonRpcFrame({ jsonrpc: "2.0", id: rpcId, result: { status: "streaming" } }));
    ws.send(encodeGatewayEventFrame("message.start", sessionId, {}));
    ws.send(
      encodeGatewayEventFrame("message.complete", sessionId, {
        text: "",
        status: "interrupted",
        usage: {},
      }),
    );
    return;
  }

  ws.send(encodeJsonRpcFrame({ jsonrpc: "2.0", id: rpcId, result: { status: "streaming" } }));
  ws.send(encodeGatewayEventFrame("message.start", sessionId, {}));

  const rawText = params.text;
  if (typeof rawText !== "string") {
    // ADR-T12-02 / ADR-T13-07: the ghost turn. rpc-ok + message.start
    // already sent; permanent silence on this socket for this request from
    // here on -- no message.complete, no error, no close. The cause is
    // logged to a file, never stdout/stderr (those are byte-fixed
    // elsewhere). The session lock still releases via the finally-equivalent
    // below, so the NEXT prompt.submit on this session works normally.
    logGatewayFailure(deps.home, {
      kind: "ghost-turn",
      sessionId,
      textType: typeof rawText,
      message: `user_message must be str, got ${typeof rawText}`,
    });
    return;
  }

  deps.registry.markBusy(sessionId);
  const controller = deps.registry.beginTurn(sessionId);
  let pendingTransport: ModelTransport | undefined;
  try {
    const dispatcher = new GatewayEventingToolDispatcher(
      deps.dispatchTool,
      {
        onToolStart: (payload) => {
          ws.send(encodeGatewayEventFrame("tool.start", sessionId, payload));
        },
        onToolComplete: (payload) => {
          ws.send(encodeGatewayEventFrame("tool.complete", sessionId, payload));
        },
      },
      deps.activity !== undefined,
    );
    // maxTokens reserves the compaction preflight's output budget (issue
    // #252, compactionThreshold, src/conversation/compaction.ts) --
    // without it (absent here before this fix, unlike commands/chat.ts and
    // commands/dashboard.ts's own cron job runtime, both of which already
    // pass profile.defaultMaxTokens) the preflight let a request through
    // with zero room reserved for the response. resolveGatewayMaxTokens is
    // null-safe: an unregistered provider name (defensive only -- every
    // real GatewayWsDeps.provider names a provider dashboard.ts already
    // resolved to build deps.createModelTransport()) just leaves the
    // reserve at ConversationRuntime's own default (0), same as before --
    // but the Codex subscription route ("openai-codex") now resolves to
    // its real profile instead of silently falling through (issue #287).
    const repository = deps.createConversationRepository();
    const transport = deps.createModelTransport();
    pendingTransport = transport;
    const runtime = new ConversationRuntime({
      ...(deps.activity ? { activity: deps.activity.conversation } : {}),
      ...(deps.openRouterTrace === undefined ? {} : { openRouterTrace: deps.openRouterTrace }),
      repository,
      transport: {
        complete: (request) => transport.complete(request),
        async close() {
          pendingTransport = undefined;
          try {
            await transport.close();
          } catch (error) {
            // driveGatewayTurn traduz o erro para o protocolo. No desligamento
            // o socket pode ter sumido e o comando também precisa da causa.
            deps.rethrow(error);
          }
        },
      },
      promptSnapshot: () => deps.sessionDefaults.systemPrompt,
      toolDispatcher: dispatcher,
      toolDefinitions: deps.toolDefinitions,
      idSource: () => sessionId,
      clock: () => Date.now() / 1000,
      maxTokens: resolveGatewayMaxTokens(deps.provider),
      // Issue #608 (AC4), fiado por #651: absent `deps.notices` means
      // `notices` is never even a key here -- exactOptionalPropertyTypes
      // forbids `notices: undefined` -- so this turn stays byte-identical.
      ...(deps.notices === undefined ? {} : { notices: deps.notices }),
      // Issue #587 (AC1), fiado por #651: same convention -- absent
      // `deps.summarize` (no `defaultAuxModel` on the resolved provider
      // profile) means `summarize` is never even a key here, and this turn's
      // compaction (if any) still falls back to the turn's own transport,
      // byte-identical to every pre-#651 gateway turn.
      ...(deps.summarize === undefined ? {} : { summarize: deps.summarize }),
      // Issue #287: forwards two compaction events onto the socket as
      // `event` frames (encodeCompactionEventFrame above) -- before that,
      // `session.compacted`/`compaction.unsupported` only ever reached a
      // test's own fake sink, never a real gateway ws client. Issue #671
      // adds a third: `compaction.aux_fallback` fires when a turn's
      // injected `deps.summarize` (an `AuxClient`'s) throws and the turn
      // falls open to its own transport (`summarizeWithFallback`,
      // `src/agent/auxiliary.ts`) -- before this issue the degradation was
      // silent on this socket (invariant 2), visible only on the CLI's
      // stderr (`commands/chat.ts`). Unlike the other two, this event IS
      // in `GatewayEventName` (`../rpc/frame.ts`), so it goes straight
      // through `encodeGatewayEventFrame` instead of the local helper.
      // Every other ConversationRuntimeEvent type is ignored here on
      // purpose: this socket already has its own dedicated frames for
      // turn/model progress (message.start/delta/complete,
      // tool.start/complete).
      eventSink: (event: ConversationRuntimeEvent) => {
        if (event.type === "session.compacted") {
          ws.send(
            encodeCompactionEventFrame(
              "session.compacted",
              event.sessionId,
              event.compaction ?? {},
            ),
          );
        } else if (event.type === "compaction.unsupported") {
          ws.send(encodeCompactionEventFrame("compaction.unsupported", event.sessionId, {}));
        } else if (event.type === "compaction.aux_fallback") {
          ws.send(
            encodeGatewayEventFrame("compaction.aux_fallback", event.sessionId, {
              code: event.code ?? "UNKNOWN_CAUSE",
            }),
          );
        }
      },
    });

    const outcome = await runWithLearnSession(sessionId, () =>
      driveGatewayTurn({
        runtime,
        activity: deps.activity,
        sessionId,
        text: rawText,
        provider: deps.provider,
        model: deps.sessionDefaults.model,
        cwd: deps.sessionDefaults.cwd,
        signal: AbortSignal.any([controller.signal, shutdown]),
        onDelta: (text) => {
          ws.send(encodeGatewayEventFrame("message.delta", sessionId, { text }));
        },
      }),
    );

    if (outcome.status === "complete") {
      try {
        curateSession(deps.home, sessionId);
      } catch (error) {
        const cause = error instanceof Error ? error.message : String(error);
        ws.send(
          encodeGatewayEventFrame("message.complete", sessionId, {
            text: outcome.text,
            status: "error",
            usage: {},
            warning: "Learning curation failed: " + cause,
          }),
        );
        return;
      }
      ws.send(
        encodeGatewayEventFrame("message.complete", sessionId, {
          text: outcome.text,
          status: "complete",
          usage: {},
        }),
      );
    } else if (outcome.status === "interrupted") {
      ws.send(
        encodeGatewayEventFrame("message.complete", sessionId, {
          text: "",
          status: "interrupted",
          usage: {},
        }),
      );
    } else {
      ws.send(
        encodeGatewayEventFrame("message.complete", sessionId, {
          text: "",
          status: "error",
          usage: {},
          warning: outcome.warning,
        }),
      );
    }
  } finally {
    // A leitura inicial da sessão pode falhar antes de o runtime instalar
    // seu finally. Nesse caso o transporte ainda pertence ao handler.
    try {
      if (pendingTransport) await pendingTransport.close();
    } finally {
      deps.registry.endTurn(sessionId);
      deps.registry.clearBusy(sessionId);
    }
  }
}

async function handleTextMessage(
  ws: WebSocket,
  text: string,
  deps: ActiveWsDeps,
  shutdown: AbortSignal,
): Promise<void> {
  const decoded = decodeJsonRpcFrame(text);
  if (!decoded.ok) {
    ws.send(encodeJsonRpcFrame(decoded.response));
    return;
  }

  if (decoded.method === "prompt.submit") {
    await handlePromptSubmit(ws, decoded.id, decoded.params, deps, shutdown);
    return;
  }

  let outcome;
  try {
    outcome = dispatchSyncRpc(deps.registry, decoded.method, decoded.params, deps.sessionDefaults);
  } catch (error) {
    // Session creation can now fail when reading a damaged profile. Keep
    // the serialized socket queue usable and report the failure to its caller.
    const message = error instanceof Error ? error.message : String(error);
    ws.send(
      encodeJsonRpcFrame({ jsonrpc: "2.0", id: decoded.id, error: { code: -32603, message } }),
    );
    return;
  }
  if (outcome.kind === "unhandled") return;
  if (outcome.kind === "error") {
    ws.send(
      encodeJsonRpcFrame({
        jsonrpc: "2.0",
        id: decoded.id,
        error: { code: outcome.code, message: outcome.message },
      }),
    );
    return;
  }
  ws.send(encodeJsonRpcFrame({ jsonrpc: "2.0", id: decoded.id, result: outcome.result }));
  if (outcome.emitSessionInfoFor !== undefined) {
    const info = deps.registry.sessionInfo({
      model: deps.sessionDefaults.model,
      tools: deps.toolNames,
      running: false,
    });
    ws.send(encodeGatewayEventFrame("session.info", outcome.emitSessionInfoFor, info));
  }
}

export type GatewayUpgradeHandler = UpgradeHandler & {
  close(): Promise<void>;
  readonly shutdownFailures: () => readonly unknown[];
};

const WS_CLOSE_GRACE_MS = 1_000;
const WS_CLOSE_DEADLINE_MS = 2_000;

export function createGatewayUpgradeHandler(deps: GatewayWsDeps): GatewayUpgradeHandler {
  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Map<WebSocket, Socket>();
  // Um socket desconectado sai do mapa, mas seu turno pode continuar
  // escrevendo no banco. O trabalho tem vida independente da conexão.
  const shutdown = new AbortController();
  const signal = deps.shutdownSignal
    ? AbortSignal.any([shutdown.signal, deps.shutdownSignal])
    : shutdown.signal;
  const stopped = () => signal.aborted;
  const active = new Set<Promise<unknown>>();
  const failures: unknown[] = [];
  // Um lote rejeita na primeira falha. Mesmo após message.complete e endTurn,
  // as chamadas irmãs podem continuar usando o registro e o banco.
  const tracked: ActiveWsDeps = {
    ...deps,
    rethrow(error) {
      if (stopped()) failures.push(error);
      throw error;
    },
    async dispatchTool(...args) {
      signal.throwIfAborted();
      const task = deps.dispatchTool(...args);
      active.add(task);
      try {
        return await task;
      } catch (error) {
        return tracked.rethrow(error);
      } finally {
        active.delete(task);
      }
    },
  };
  let closePromise: Promise<void> | undefined;

  const onUpgrade: UpgradeHandler = (head, socket, extra) => {
    if (stopped()) {
      socket.destroy();
      return;
    }
    const { path, query } = splitPathAndQuery(head.path);

    if (path !== WS_PATH || FORBIDDEN_WS_PATHS.has(path)) {
      write403(socket);
      return;
    }

    wss.handleUpgrade(fakeIncomingMessage(head), socket, extra, (ws) => {
      sockets.set(ws, socket);
      ws.once("close", () => {
        sockets.delete(ws);
      });
      if (stopped()) {
        ws.terminate();
        return;
      }
      if (!isAuthorized(query, deps.auth)) {
        ws.close(4401, "");
        return;
      }

      ws.send(encodeGatewayEventFrame("gateway.ready", null, { skin: { name: "lohra" } }));

      // A socket is strictly serial (L19): the loop only reads the next
      // message after the current one's handling fully resolves. A naive
      // fire-and-forget "message" listener would process a session.list
      // sent mid-stream concurrently with prompt.submit instead of queuing
      // it behind message.complete -- chain each handler onto the previous
      // one instead of awaiting inside the listener itself (ws needs the
      // listener to return synchronously to keep receiving frames).
      let queue: Promise<void> = Promise.resolve();
      ws.on("message", (data, isBinary) => {
        if (isBinary) {
          // A single binary frame kills the socket with no close frame, no
          // code, no error -- reproduced deliberately (L6, assertion 24).
          ws.terminate();
          return;
        }
        const text = Buffer.from(data as Buffer).toString("utf8");
        queue = queue.then(async () => {
          if (stopped()) return;
          const task = handleTextMessage(ws, text, tracked, signal);
          active.add(task);
          try {
            await task;
          } catch (error) {
            if (stopped()) failures.push(error);
            else {
              logGatewayFailure(deps.home, { kind: "message-handler-failed" });
              ws.terminate();
            }
          } finally {
            active.delete(task);
          }
        });
      });
    });
  };

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    // Publique a promessa antes de abortar. Um consumidor pode chamar
    // close() de novo dentro do próprio listener de abort.
    closePromise = Promise.resolve().then(async () => {
      await Promise.all(
        [...sockets].map(
          ([ws, socket]) =>
            new Promise<void>((resolve) => {
              if (ws.readyState === ws.CLOSED) {
                resolve();
                return;
              }
              let settled = false;
              const finish = (): void => {
                if (settled) return;
                settled = true;
                clearTimeout(graceTimer);
                clearTimeout(deadlineTimer);
                ws.off("close", finish);
                ws.off("error", onError);
                resolve();
              };
              const onError = (error: Error): void => {
                failures.push(error);
                socket.destroy();
              };
              ws.once("close", finish);
              ws.on("error", onError);
              const graceTimer = setTimeout(() => {
                try {
                  ws.terminate();
                } catch (error) {
                  failures.push(error);
                  socket.destroy();
                }
              }, WS_CLOSE_GRACE_MS);
              const deadlineTimer = setTimeout(() => {
                failures.push(new Error("websocket did not close before shutdown deadline"));
                socket.destroy();
                finish();
              }, WS_CLOSE_DEADLINE_MS);
              try {
                ws.close(1001, "server shutdown");
              } catch (error) {
                failures.push(error);
                socket.destroy();
              }
            }),
        ),
      );
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          closeTimer = setTimeout(() => {
            reject(new Error("websocket server did not close before shutdown deadline"));
          }, WS_CLOSE_DEADLINE_MS);
          wss.close((error) => {
            if (error) reject(error);
            else resolve();
          });
        });
      } catch (error) {
        failures.push(error);
      } finally {
        clearTimeout(closeTimer);
      }
      await Promise.allSettled(active);
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1)
        throw new AggregateError(failures, "gateway websocket shutdown failed", {
          cause: failures[0],
        });
    });
    shutdown.abort();
    return closePromise;
  };

  return Object.assign(onUpgrade, { close, shutdownFailures: () => failures.slice() });
}
