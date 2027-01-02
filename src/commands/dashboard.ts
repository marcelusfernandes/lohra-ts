import { VERSION } from "../version.js";
import { generateSessionToken } from "../gateway/auth.js";
import { LEVELS } from "../cli/arg-validation.js";
import { registerShutdownTrigger } from "../cli/shutdown-trigger.js";
import { resolveAuthRoute, resolveCredentials } from "../auth/credentials.js";
import { noCodexModelMessage, resolveCodexDefaultModel } from "../auth/codex.js";
import { preferredModel } from "../providers/default-model.js";
import {
  CODEX_PROVIDER,
  getProviderProfile,
  resolveApiKey,
  type ProviderProfile,
} from "../providers/index.js";
import {
  loadProjectContext,
  buildSystemPrompt,
  doctrineText,
  harnessText,
  resolveDoctrineTier,
} from "../context/index.js";
import { loadSoul, MemoryStore } from "../memory/index.js";
import { SkillStore } from "../skills/index.js";
import { createTurnNoticesPort } from "../context/notices-overlay.js";
import { openStateForEnvironment, SessionRepository } from "../state/index.js";
import { GatewaySessionRegistry } from "../gateway/session-service.js";
import { createGatewayToolRuntime } from "../gateway/tools.js";
import { createGatewayUpgradeHandler } from "../gateway/ws/connection.js";
import { startGatewayHttpServer } from "../gateway/http/server.js";
import { routeGatewayRequest, type RouteContext } from "../gateway/http/routes.js";
import { CommandShutdown } from "./command-shutdown.js";
import { noProvider } from "./chat-boundary.js";
import { detectChatProvider, type ChatProviderDetection } from "./provider-detectado.js";
import { subscriptionProviderRefusal } from "./subscription-guard.js";
import {
  AnthropicMessagesModel,
  ChatCompletionsModel,
  ConversationRuntime,
  ResponsesModel,
  SqliteConversationRepository,
} from "../conversation/index.js";
import type { ModelTransport } from "../conversation/types.js";
import {
  AnthropicMessagesClient,
  buildClient,
  createResponsesClient,
  getTransport,
  type ChatCompletionsClient,
  type ResponsesClient,
} from "../transports/index.js";
import { AuxClient } from "../agent/auxiliary.js";
import { ClientPool } from "../agent/client-pool.js";
import { buildOrchestrationCore, orchestrationToolHandlers } from "../orchestration/chat-wiring.js";
import { NonClosingTransport } from "../orchestration/non-closing-transport.js";
import { resolveFanout } from "../orchestration/fanout-config.js";
import { loadPriceOverrides } from "../pricing/index.js";
import { OpenAIImagesAdapter } from "../media/index.js";
import { registerConfiguredMcpServers } from "../mcp/index.js";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  AuditTrail,
  OPERATOR_TIERS_FILE,
  OrchestrationChildRuntime,
  productionOwnershipStore,
  templateLoader,
  workflowStatusHandler,
  WorkflowService,
} from "../workflow/index.js";
// Issue #369: not re-exported by `../workflow/index.js` — Files omits
// `src/workflow/index.ts`, so this imports the module directly.
import { observeTurn, openActivityHost } from "../watch/host-integration.js";
import { WorkflowLiveTail } from "../workflow/live-tail.js";
import { templateContext } from "../workflow/template-context.js";
import {
  currentLearnSessionId,
  runWithLearnSession,
  curateSession,
  learnedBlock,
  listLearnings,
} from "../learn/index.js";
import { composeSessionTools, createSessionToolBase } from "./session-tools.js";
import { CronStore } from "../cron/store.js";
import { runSchedulerLoop } from "../cron/scheduler.js";
import { RegistryToolDispatcher } from "../tools/index.js";

const GATEWAY_VERSION = VERSION;
const DEFAULT_PORT = 9119;
const DEFAULT_HOST = "127.0.0.1";

// `--host` fora deste conjunto expõe o gateway além do loopback, o gatilho
// de reavaliação registrado em `docs/gate-decision.md` (L22). Nomes, não
// endereços resolvidos por DNS: comparação literal, sem I/O de rede.
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1"]);

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host);
}

// IPv6 literals need brackets in a URL authority (`http://[::1]:9119`); an
// IPv4 literal or hostname never contains ":", so this is a no-op for them.
function formatHostForUrl(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}

export interface DashboardCommandOptions {
  // Already resolved by cli.ts's single parseCommand(DASHBOARD_SPEC, ...)
  // call (issue #222) -- this function never re-scans argv itself, so it
  // can't drift from what was actually validated the way its old
  // standalone option() helper (argv.indexOf(name)) once did: that helper
  // never recognized `--flag=value` nor unambiguous-prefix abbreviation,
  // even though parseCommand already accepted both and serve already read
  // from this same map.
  readonly flags: ReadonlyMap<string, string | true>;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly codexHome: string;
  readonly cwd: string;
  readonly stderr: (text: string) => void;
  // Injectable for tests: 0 binds an ephemeral port and skips the
  // print-before-bind ordering (assertion 55) since there is no fixed port
  // to announce in advance; omit to use the real default 9119.
  readonly port?: number;
  readonly publicErrors?: boolean;
  // Injectable for tests: registers the shutdown trigger instead of a real
  // OS signal, so a test can drive shutdown without signaling the whole
  // test process. Defaults to registerShutdownTrigger (SIGTERM+SIGINT).
  readonly registerShutdownTrigger?: (handler: () => void) => void;
}

function stringFlag(flags: ReadonlyMap<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function isAddressInUse(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: string }).code === "EADDRINUSE"
  );
}

export async function runDashboard(options: DashboardCommandOptions): Promise<number> {
  const shutdown = new CommandShutdown(options.publicErrors);
  return shutdown.run(
    () => openDashboard(options, shutdown),
    (code) => code,
  );
}

async function openDashboard(
  options: DashboardCommandOptions,
  shutdown: CommandShutdown,
): Promise<number> {
  const insecure = options.flags.has("--insecure");
  const host = stringFlag(options.flags, "--host") ?? DEFAULT_HOST;

  // Concretiza a reavaliação do L22 (`docs/gate-decision.md`): um `--host`
  // fora de loopback SEMPRE exige o token de sessão. Sem `--insecure` o
  // token já é obrigatório por padrão (nada a fazer); com `--insecure`, a
  // combinação é recusada aqui, antes de qualquer bind ou I/O de rede --
  // erro no mesmo formato dos erros de arg-spec (banner + `lohra: error:`).
  if (insecure && !isLoopbackHost(host)) {
    options.stderr(
      `${LEVELS.dashboard.banner}lohra: error: --insecure cannot be combined with --host ${host}: ` +
        "binding outside loopback (127.0.0.1, localhost, ::1) requires the session token\n",
    );
    return 2;
  }

  // Issue #221: LOHRA_DASHBOARD_SESSION_TOKEN="" (or whitespace-only) used
  // to fall through to `?? generateSessionToken()` untouched -- undefined is
  // "not set", but an empty string IS set, so the fallback never ran, and
  // the gateway ended up with an empty expectedToken. Combined with #4's
  // non-loopback --host, that opened the gateway on the network with no
  // real authentication (timingSafeTokenEqual("", "") used to be true).
  // Refused here, before route/credential resolution or any bind, same
  // CLI-shaped error as the --insecure refusal above.
  const rawToken = options.environment.LOHRA_DASHBOARD_SESSION_TOKEN;
  if (rawToken !== undefined && rawToken.trim() === "") {
    options.stderr(
      `${LEVELS.dashboard.banner}lohra: error: LOHRA_DASHBOARD_SESSION_TOKEN vazio; ` +
        "gere um token ou não defina a variável\n",
    );
    return 2;
  }

  const route = resolveAuthRoute(options.home); // #630: route.error guard mirrors chat.ts:157
  if (route.error) {
    options.stderr(`${route.error}\n`);
    return 2;
  }
  const provider = stringFlag(options.flags, "--provider");
  const explicitModel = stringFlag(options.flags, "--model");

  let model: string;
  let providerName: string;
  let profile: ProviderProfile;
  let poolClient: ChatCompletionsClient | AnthropicMessagesClient | ResponsesClient;
  let imageGenerator: OpenAIImagesAdapter | undefined;
  let createModelTransport: () => ModelTransport;
  if (route.mode === "subscription") {
    // Issue #457 (dashboard mirror of #440/PR #455, chat.ts:172-179): an
    // explicit --provider used to be discarded here in total silence (never
    // even read) while --model still reached the Codex Responses transport
    // -- a route mismatch the provider only caught with a 400. Refuse
    // before any network call (ahead of resolveCredentials, so a
    // near-expiring token never triggers a wasted refresh POST). --model
    // alone (no --provider) is unaffected -- see subscription-guard.ts.
    const refusal = subscriptionProviderRefusal(provider);
    if (refusal !== null) {
      options.stderr(`${refusal}\n`);
      return 2;
    }
    let credentials;
    try {
      credentials = await resolveCredentials(options.home, { codexHome: options.codexHome });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      options.stderr(`subscription mode: ${detail}\n`);
      return 2;
    }
    if (credentials === null) {
      options.stderr("subscription mode: not logged in\n");
      return 2;
    }
    // #998: mesmo padrão do chat — o do Codex, nunca um nome fixo.
    const codexModel =
      preferredModel(CODEX_PROVIDER, options.environment, explicitModel) ??
      resolveCodexDefaultModel(options.codexHome);
    if (codexModel === null) {
      options.stderr(`${noCodexModelMessage(options.codexHome)}\n`);
      return 2;
    }
    model = codexModel;
    // The real profile name ("openai-codex"), never the string literal
    // "codex" -- that alias was never registered on purpose (see
    // getProviderProfileIncludingCodex, src/providers/registry.ts), so it
    // used to make the gateway ws's own getProviderProfile(deps.provider)
    // resolve to null downstream: maxTokens fell back to 0 and the context
    // window resolution missed the Codex floor entirely (issue #287).
    providerName = CODEX_PROVIDER.name;
    profile = CODEX_PROVIDER;
    poolClient = createResponsesClient({
      baseUrl: credentials.baseUrl,
      token: credentials.token,
      accountId: credentials.accountId,
      headers: credentials.headers,
    });
    shutdown.defer("poolClient", () => poolClient.close());
    // T11's approved streaming seam (091d540) never gave ResponsesModel a
    // `streaming` constructor flag -- only ChatCompletionsModel and
    // AnthropicMessagesModel got one. This session's own provisional seam
    // had added one, but that commit was dropped at rebase per the
    // coordinator's ruling (drop-and-adopt T11's version outright, no
    // reconciliation). Reported as a real gap, not silently filled here:
    // the subscription/Codex path currently cannot stream deltas --
    // ResponsesModel.complete() always calls create(), which is a thin
    // wrapper always passing empty stream callbacks.
    createModelTransport = () =>
      new ResponsesModel(
        createResponsesClient({
          baseUrl: credentials.baseUrl,
          token: credentials.token,
          accountId: credentials.accountId,
          headers: credentials.headers,
        }),
      );
  } else {
    // Issue #604: mesma regra de `chat.ts` -- sem `--provider`, usa o
    // provedor que `doctor` reporta como `detected_provider` antes de cair
    // na fronteira de sempre.
    const detected = provider === undefined ? detectChatProvider(options.environment) : null;
    if (detected?.provider === null) {
      options.stderr(detected.detail !== null ? `${detected.detail}\n` : noProvider);
      return 2;
    }
    const resolvedProviderName = provider ?? (detected as ChatProviderDetection).provider;
    if (resolvedProviderName === null) throw new Error("internal: no provider resolved (#604)");
    const resolvedProfile = getProviderProfile(resolvedProviderName);
    if (resolvedProfile === null) {
      options.stderr(`unknown provider '${resolvedProviderName.toLowerCase()}'\n`);
      return 2;
    }
    profile =
      options.environment.LOHRA_PROVIDER_BASE_URL === undefined
        ? resolvedProfile
        : Object.freeze({
            ...resolvedProfile,
            baseUrl: options.environment.LOHRA_PROVIDER_BASE_URL,
          });
    const key = resolveApiKey(profile.name, options.environment);
    if (profile.apiMode === "chat_completions" && key === null && profile.requiresApiKey) {
      options.stderr(
        `could not initialize the ${profile.name} client: Missing credentials. ` +
          "Please pass an `api_key`, `workload_identity`, `admin_api_key`, or set the `OPENAI_API_KEY` or `OPENAI_ADMIN_KEY` environment variable.\n",
      );
      return 2;
    }
    model =
      preferredModel(profile, options.environment, explicitModel) ??
      profile.fallbackModels[0] ??
      "unknown";
    providerName = profile.name;
    const apiKey = key ?? (profile.name === "ollama" ? "lohra-local" : "");
    poolClient = buildClient(profile, apiKey);
    shutdown.defer("poolClient", () => poolClient.close());
    if (profile.apiMode === "chat_completions") {
      imageGenerator = new OpenAIImagesAdapter({ apiKey, baseUrl: profile.baseUrl });
      shutdown.defer("image", () => imageGenerator?.close());
    }
    if (route.note !== undefined) options.stderr(`${route.note}\n`);
    // Fresh client + transport per turn, streaming:true (this gateway's own
    // layer decides to stream -- onDelta alone does nothing, see the
    // provisional seam commit) -- matches "cada request cria Agent novo".
    createModelTransport = () => {
      const client = buildClient(profile, apiKey);
      return client instanceof AnthropicMessagesClient
        ? new AnthropicMessagesModel(client, true)
        : new ChatCompletionsModel(client, true);
    };
  }

  const token = rawToken ?? generateSessionToken();
  // Issue #579 (épico #575, P3): resolvido uma vez, aqui — `profile` já
  // está fixo neste ponto (linhas 156-260 acima) — nunca dentro de um
  // closure que roda a cada turno (invariante 1 do CLAUDE.md).
  const doctrine = doctrineText(
    resolveDoctrineTier({ providerName: profile.name, environment: options.environment }),
  );
  // Issue #580 (épico #575, P4): `dashboard` só tem o modo "interactive" —
  // não existe `--json`/`--no-input` em `DASHBOARD_SPEC`
  // (`src/cli/arg-spec.ts`) — e nunca chama `approval.setYolo`, então
  // `yolo` fica no default `false` de `harnessText`.
  const harness = harnessText({ mode: "interactive" });
  // Issue #580 AC 3: dashboard monta o prompt com os MESMOS inputs de chat
  // (`chat.ts`'s `snapshot()`) — identidade, memória, perfil e índice de
  // skills, nunca só doutrina + Environment como antes desta issue.
  const identity = loadSoul(options.home);
  const memoryStore = new MemoryStore(options.home);
  const memory = memoryStore.snapshot();
  const builtinSkills = resolvePath(
    dirname(fileURLToPath(import.meta.url)),
    "../../assets/skills/workflow-authoring",
  );
  const skillStore = new SkillStore(
    options.home,
    [join(options.cwd, ".claude", "skills")],
    [builtinSkills],
  );
  const promptInputs = {
    ...(identity === undefined ? {} : { identity }),
    doctrine,
    harness,
    ...(memory.memory ? { memorySnapshot: memory.memory } : {}),
    ...(memory.user ? { userProfile: memory.user } : {}),
    skillsIndex: skillStore.snapshot(),
  };
  const projectPromptInputs = () => {
    const context = loadProjectContext(options.cwd);
    return { contextFiles: context.instructions, environmentHints: context.hints };
  };
  // A later job or WS session gets the current project and notes. The
  // session persists these bands and reuses them on subsequent turns.
  const systemPromptSnapshot = () =>
    buildSystemPrompt({
      ...promptInputs,
      ...projectPromptInputs(),
      learned: learnedBlock(listLearnings(options.home)),
      workflowRevisions: templateContext(options.home, connection.database, (message) => {
        options.stderr(message + "\n");
      }),
    });

  const connection = openStateForEnvironment(options.environment);
  const activity = openActivityHost(connection, options.environment);
  shutdown.defer("database", async () => {
    await activity?.close();
    connection.close();
  });
  const sessions = new SessionRepository(connection.database, undefined, connection.ftsEnabled);
  const registry = new GatewaySessionRegistry(sessions, systemPromptSnapshot);
  // Issue #401: the ownership store is built AFTER `toolBase` (it needs
  // `toolBase.noticesSink.warnState`, below) but the sink's `ownership`
  // resolver needs the store — a mutable one-field box breaks the cycle:
  // `ownership` only ever READS `ownershipRef.store` once a run is live,
  // long after it is assigned, never before.
  const ownershipRef: { store?: ReturnType<typeof productionOwnershipStore> } = {};
  const toolBase = createSessionToolBase(connection.database, options.environment, {
    ownership: (runId) => {
      const store = ownershipRef.store;
      if (store === undefined) return null;
      const fence = store.locks.runFenceOf(runId);
      return fence === null ? null : { fence, holder: store.holder, now: store.ownershipOf().now };
    },
  });
  const mcpManager = await registerConfiguredMcpServers(toolBase.registry, {
    configPath: join(options.home, "mcp.json"),
  });
  shutdown.defer("mcp", () => mcpManager?.shutdown());
  const clientPool = new ClientPool(profile, poolClient, {
    home: options.home,
    codexHome: options.codexHome,
    environment: options.environment,
  });
  shutdown.defer("pool", () => clientPool.close());
  // Issue #587 (AC1), fiado à gateway WS pela #651: wires BOTH the cron job
  // runner's ConversationRuntime and the interactive WS path's
  // (`createGatewayUpgradeHandler` below) the same way — absent
  // `defaultAuxModel` means byte-identical to before #587 on either surface.
  const auxTransport = profile.defaultAuxModel ? getTransport(profile.apiMode) : null;
  const aux =
    auxTransport === null
      ? null
      : new AuxClient({
          client: poolClient,
          transport: auxTransport,
          chosenModel: model,
          defaultAuxModel: profile.defaultAuxModel,
        });
  // Issue #589 wired this into the cron job runner only, one instance per
  // job run; issue #651 hoists it here (built ONCE, process-scoped) so the
  // interactive WS path (`createGatewayUpgradeHandler` below) can share the
  // SAME port instead of a caller-per-surface fork — same
  // `toolBase.noticesRepository`/`sessions`/`toolBase.noticesSink.warn` as
  // before, no behavior change for the cron job's own turns.
  const notices = createTurnNoticesPort({
    repository: toolBase.noticesRepository,
    sessions,
    warning: toolBase.noticesSink.warn,
  });
  const pricingOverrides = loadPriceOverrides(join(options.home, "pricing.json"));
  // Issue #978: one dispatch for the leaves' composition AND the runtime's
  // model-free `callTool` (`OrchestrationChildRuntime` below).
  const baseDispatch = toolBase.registry.dispatch.bind(toolBase.registry);
  const orchestrationCore = buildOrchestrationCore({
    activity: activity?.delegation,
    workflowActivity: activity?.workflow,
    fanout: resolveFanout(undefined, undefined, options.environment),
    sessions,
    parentSessionId: randomUUID().replaceAll("-", ""),
    clientPool,
    baseDispatch,
    parentToolDefinitions: toolBase.registry.getDefinitions(),
    defaultModel: model,
    cwd: options.cwd,
    pricingOverrides,
    // Issue #987: the `execution` tier of the same file the workflow service reads.
    tiersPath: join(options.home, OPERATOR_TIERS_FILE),
  });
  shutdown.defer("core", () => orchestrationCore.shutdown(options.home));
  // Issue #369: the ring buffer is per-process, per-service; `push` never
  // throws (a bad event never aborts the run it watches), so wiring it
  // straight into `onLiveEvent` is safe unconditionally. Issue #401: the
  // ONE sink `toolBase` built, not a fresh `console.warn` closure.
  const liveTail = new WorkflowLiveTail(toolBase.noticesSink.warn);
  // Durable by default: the store is built over THIS root's own
  // connection.database (#101), never a second one, and the leaf sandbox
  // OrchestrationChildRuntime now installs (#107) is what lets its runs
  // actually spawn tool-using leaves instead of denying them fail-closed.
  // Issue #401: `warning` routes a `StateWarning` straight into
  // `toolBase.noticesSink.warnState` — still prints to stderr via the
  // sink's own fallback (a refused owned write never disappears in
  // silence, #135) AND records the same warning in `operator_notices`.
  // Issue #426 (3ª emenda): `notices` is the SAME repository
  // `toolBase.noticesRepository`/`workflow_notices` already share — a route
  // fault's lesson lands as a durable notice, not just a `warn`.
  const store = productionOwnershipStore(connection.database, {
    warning: toolBase.noticesSink.warnState,
    notices: toolBase.noticesRepository,
  });
  ownershipRef.store = store;
  const workflowService = new WorkflowService({
    runtime: new OrchestrationChildRuntime(
      orchestrationCore,
      baseDispatch,
      undefined,
      activity?.workflow,
    ),
    ...(activity ? { onEvent: activity.workflow.observe() } : {}),
    environment: options.environment,
    homeRoot: options.home,
    sessionIdForTaint: currentLearnSessionId,
    loader: templateLoader(options.home),
    store,
    auditTrail: new AuditTrail(toolBase.auditRepository, {
      warning: toolBase.noticesSink.warn,
    }),
    // Issue #401: unifies this process's `WorkflowService`-level warnings
    // (`this.warn` inside `service.ts`) into the same sink.
    onWarning: toolBase.noticesSink.warn,
    onLiveEvent: (event) => {
      liveTail.push(event);
    },
  });
  let reason: "operator" | "signal" = "operator";
  shutdown.defer("workflow", () => workflowService.shutdown(reason));
  const visionRunner = createModelTransport();
  shutdown.defer("vision", () => visionRunner.close());
  const sessionTools = composeSessionTools({
    base: toolBase,
    home: options.home,
    cwd: options.cwd,
    environment: options.environment,
    sessions,
    workflowService,
    orchestrationHandlers: orchestrationToolHandlers(orchestrationCore, clientPool),
    visionRunner,
    ...(imageGenerator === undefined ? {} : { imageGenerator }),
    visionModel: model,
    imageModel: model,
    supportsVision: profile.supportsVision,
    // Issue #1009: one registry serves every session. The id is the turn
    // bound with runWithLearnSession, not the newest root session.
    learnSessionId: () => currentLearnSessionId(),
  });
  // `composeSessionTools` (`session-tools.ts:93`, outside this issue's
  // Files) wires `workflow_status` tail-less — this second, narrower
  // override is the one call that actually threads `liveTail` into the
  // tool surface, same registry, same generation bump.
  sessionTools.registry.overrideHandlers({
    workflow_status: workflowStatusHandler(workflowService, liveTail),
  });
  const toolRuntime = createGatewayToolRuntime(options.home, sessionTools.registry);
  const openRouterTrace = options.environment.LOHRA_OPENROUTER_TRACE === "1";
  const cronStore = new CronStore(options.home);
  cronStore.list();
  const scheduler = new AbortController();
  // O lote do turno rejeita na primeira falha. Uma irmã pode continuar
  // executando mesmo depois do retorno de runJob.
  const cronTools = new Set<Promise<string>>();
  const cronFailures: unknown[] = [];
  // tick registra um diagnóstico e continua. Durante o encerramento o
  // comando também precisa conservar as causas das rejeições tardias.
  const rethrow = (error: unknown): never => {
    if (scheduler.signal.aborted) cronFailures.push(error);
    throw error;
  };
  const cronDispatcher = new RegistryToolDispatcher(async (name, args) => {
    scheduler.signal.throwIfAborted();
    const task = sessionTools.dispatch(name, args);
    cronTools.add(task);
    try {
      return await task;
    } catch (error) {
      return rethrow(error);
    } finally {
      cronTools.delete(task);
    }
  });
  shutdown.defer(
    "pending",
    async () => {
      await Promise.allSettled(cronTools);
      if (cronFailures.length === 1) throw cronFailures[0];
      if (cronFailures.length > 1)
        throw new AggregateError(cronFailures, "cron shutdown failed", { cause: cronFailures[0] });
    },
    () => cronFailures.slice(),
  );
  let wakeScheduler: (() => void) | undefined;
  const schedulerLoop = runSchedulerLoop({
    store: cronStore,
    diagnostics: (message) => {
      options.stderr(`${message}\n`);
    },
    stop: { isSet: () => scheduler.signal.aborted },
    wait: (milliseconds) =>
      new Promise<void>((resolveWait) => {
        if (scheduler.signal.aborted) {
          resolveWait();
          return;
        }
        const timer = setTimeout(resolveWait, milliseconds);
        wakeScheduler = () => {
          clearTimeout(timer);
          resolveWait();
        };
      }),
    runJob: async (job) => {
      scheduler.signal.throwIfAborted();
      const transport = createModelTransport();
      try {
        // Issue #589: same repository `workflow_notices` reads — a job
        // whose prior run left a pending notice overlays it here too.
        // Issue #651: `notices` is the ONE process-scoped port built above,
        // shared with the WS path below — not a fresh one per job run.
        const jobSessionId = randomUUID().replaceAll("-", "");
        const runtime = new ConversationRuntime({
          ...(activity ? { activity: activity.conversation } : {}),
          openRouterTrace,
          repository: new SqliteConversationRepository(sessions),
          transport: new NonClosingTransport(transport),
          promptSnapshot: systemPromptSnapshot,
          toolDefinitions: sessionTools.toolDefinitions,
          toolDispatcher: cronDispatcher,
          idSource: () => jobSessionId,
          clock: () => Date.now() / 1_000,
          maxTokens: profile.defaultMaxTokens,
          pricingOverrides,
          notices,
          ...(aux === null ? {} : { summarize: aux.summarizer() }),
        });
        // No sessionId argument: this id is new, so runTurn creates the row.
        // An explicit id that is not already stored is SESSION_NOT_FOUND.
        await runWithLearnSession(jobSessionId, () =>
          observeTurn(activity, jobSessionId, () =>
            runtime.runTurn({
              input: job.prompt,
              signal: scheduler.signal,
              provider: providerName,
              model,
              cwd: options.cwd,
            }),
          ),
        );
        curateSession(options.home, jobSessionId);
      } finally {
        try {
          await transport.close();
        } catch (error) {
          rethrow(error);
        }
      }
    },
  }).then(
    () => null,
    (error: unknown) => ({ error }),
  );
  shutdown.defer("scheduler", async () => {
    scheduler.abort();
    wakeScheduler?.();
    const failure = await schedulerLoop;
    if (failure) throw failure.error;
  });

  const routeContext: RouteContext = {
    expectedToken: token,
    authRequired: !insecure,
    handlers: {
      status: () => ({ ok: true, version: GATEWAY_VERSION, sessions: registry.list().length }),
      sessions: () => ({ sessions: registry.list() }),
      messages: (sessionId) => ({ messages: registry.history(sessionId) }),
      config: () => ({ version: GATEWAY_VERSION, auth_required: !insecure }),
    },
  };

  const onUpgrade = createGatewayUpgradeHandler({
    registry,
    activity,
    shutdownSignal: scheduler.signal,
    auth: { authRequired: !insecure, expectedToken: token },
    // Legacy rows without persisted bands retain the dashboard boot fallback.
    sessionDefaults: {
      model,
      systemPrompt: buildSystemPrompt({ ...promptInputs, ...projectPromptInputs() }).text,
      cwd: options.cwd,
    },
    toolNames: toolRuntime.toolNames,
    toolDefinitions: toolRuntime.toolDefinitions,
    home: options.home,
    provider: providerName,
    openRouterTrace,
    createModelTransport,
    createConversationRepository: () => new SqliteConversationRepository(sessions),
    dispatchTool: toolRuntime.dispatch,
    // Issue #608 (AC4) / #587 (AC1), fiados pela #651: every real WS turn
    // now overlays pending operator notices and — with `defaultAuxModel` —
    // compacts through the same `AuxClient` the cron job runtime uses.
    notices,
    ...(aux === null ? {} : { summarize: aux.summarizer() }),
  });

  shutdown.defer("websocket", () => onUpgrade.close(), onUpgrade.shutdownFailures);

  // Mirrors the oracle's `dashboard --port <n>` flag (T12 baseline harness's
  // dash_launcher.py passes --port explicitly for hermetic testing).
  // options.port stays available for programmatic/test injection and wins
  // over the parsed --port flag when both are present.
  const flagPort = stringFlag(options.flags, "--port");
  const requestedPort = options.port ?? (flagPort === undefined ? DEFAULT_PORT : Number(flagPort));
  const displayHost = formatHostForUrl(host);
  const printBootLines = (port: number): void => {
    options.stderr(`Lohra dashboard: http://${displayHost}:${String(port)}\n`);
    options.stderr(
      insecure
        ? `WebSocket:       ws://${displayHost}:${String(port)}/api/ws\n`
        : `WebSocket:       ws://${displayHost}:${String(port)}/api/ws?token=${token}\n`,
    );
  };

  // The oracle prints its boot lines (including the WS token) BEFORE the
  // bind actually completes -- a port-busy failure still shows the token
  // line on stderr first (assertion 55). Reproduced by printing ahead of
  // listen() whenever a concrete port is requested. Ephemeral requests
  // (port 0, used by tests that don't care about this ordering and need
  // the real assigned port to build client URLs) print after binding
  // instead, since there is nothing meaningful to announce in advance.
  if (requestedPort !== 0) printBootLines(requestedPort);

  let server;
  try {
    server = await startGatewayHttpServer({
      host,
      port: requestedPort,
      onRequest: (request) => Promise.resolve(routeGatewayRequest(request.head, routeContext)),
      onUpgrade,
    });
  } catch (error) {
    if (!isAddressInUse(error)) throw error;
    shutdown.operation(error);
    return 3;
  }
  shutdown.defer("listener", () => server.close());
  if (requestedPort === 0) printBootLines(server.port);

  // Registrar fora da promessa preserva uma exceção síncrona do registro
  // mesmo quando ele já entregou o sinal. Corte a admissão no próprio sinal.
  let stop!: () => void;
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
  });
  (options.registerShutdownTrigger ?? registerShutdownTrigger)(() => {
    if (reason === "signal") return;
    reason = "signal";
    scheduler.abort();
    stop();
  });
  await stopped;
  return 0;
}
