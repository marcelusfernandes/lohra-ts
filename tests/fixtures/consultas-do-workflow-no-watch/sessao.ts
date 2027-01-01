import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { composeSessionTools, createSessionToolBase } from "../../../src/commands/session-tools.js";
import { ConversationRuntime } from "../../../src/conversation/index.js";
import { OrchestrationCore } from "../../../src/orchestration/core.js";
import { usage } from "../../../src/pricing/usage.js";
import { RequestRepository } from "../../../src/server/request-repository.js";
import { openStateForEnvironment, SessionRepository } from "../../../src/state/index.js";
import { RegistryToolDispatcher } from "../../../src/tools/dispatch.js";
import type { ToolRegistry } from "../../../src/tools/registry.js";
import type { NormalizedResponse } from "../../../src/transports/index.js";
import { openActivityHost, observeTurn } from "../../../src/watch/host-integration.js";
import { WorkflowLiveTail } from "../../../src/workflow/live-tail.js";
import { OrchestrationChildRuntime } from "../../../src/workflow/orchestration-runtime.js";
import { productionOwnershipStore } from "../../../src/workflow/ownership-store.js";
import { WorkflowService } from "../../../src/workflow/service.js";
import { templateLoader } from "../../../src/workflow/templates.js";
import { workflowStatusHandler } from "../../../src/workflow/tool.js";
import { environment } from "../abertura-do-watch/processo.js";

export const hidden = "WATCH_PRIVADO_CONSULTAS_1408";
export const runId = hidden + "_RUN_1";
const session = hidden + "_SESSAO";
const now = 1_700_000_000;
const spent = usage({ inputTokens: 12, outputTokens: 4 });

export function answer(...actions: readonly (readonly [string, object])[]): NormalizedResponse {
  return {
    content: actions.length === 0 ? hidden : null,
    reasoning: null,
    providerData: null,
    usage: spent,
    toolCalls: actions.map(([name, args], index) => ({
      id: hidden + "_" + name + "_" + String(index),
      name,
      arguments: JSON.stringify(args),
      providerData: null,
    })),
    finishReason: actions.length === 0 ? "stop" : "tool_calls",
  };
}

export function sessionFixture(
  root: string,
  hasTail: boolean,
  observe: boolean,
  cleanup: (() => Promise<void>)[],
) {
  const ledger = join(root, "efeitos");
  const env = { ...environment(root), LOHRA_WATCH: observe ? "1" : "0" };
  const connection = openStateForEnvironment(env);
  const host = openActivityHost(connection, env);
  const base = createSessionToolBase(connection.database, env);
  const sessions = new SessionRepository(connection.database, () => now, connection.ftsEnabled);
  const store = productionOwnershipStore(connection.database, { now: () => now, holder: hidden });
  const dispatch = base.registry.dispatch.bind(base.registry);
  let release!: () => void;
  const child = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requests = 0;
  let childCount = 0;
  const core = new OrchestrationCore({
    runChild: async (id, config) => {
      host?.workflow.child(config, id);
      appendFileSync(ledger, "entrada\n");
      await child;
      appendFileSync(ledger, "saída\n");
      return {
        status: "complete",
        output: hidden + "_RESULTADO",
        tokensIn: 7,
        tokensOut: 3,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        retryAfter: null,
        model: "local",
        provider: "local",
        errorKind: null,
      };
    },
    maxParallel: 1,
    maxSubsessions: 1,
    buildSubagentPrompt: () => hidden,
    idSource: () => hidden + "_FILHO_" + String(++childCount),
  });
  const tail = hasTail ? new WorkflowLiveTail() : undefined;
  let nextId = 0;
  const service = new WorkflowService({
    runtime: new OrchestrationChildRuntime(core, dispatch, undefined, host?.workflow),
    ...(host && { onEvent: host.workflow.observe() }),
    ...(tail && { onLiveEvent: (event) => tail.push(event) }),
    homeRoot: env.LOHRA_HOME,
    environment: env,
    store,
    idSource: () => hidden + "_RUN_" + String(++nextId),
    loader: templateLoader(env.LOHRA_HOME),
  });
  cleanup.push(async () => {
    release();
    try {
      await service.shutdown();
      await host?.close();
      await core.shutdown(env.LOHRA_HOME);
    } finally {
      connection.close();
    }
  });
  const run = (
    script: readonly NormalizedResponse[],
    options: {
      readonly override?: Parameters<ToolRegistry["overrideHandlers"]>[0];
      readonly canDispatch?: () => boolean;
    } = {},
  ) => {
    const transport = {
      complete: () => {
        const response = script[requests++];
        return response
          ? Promise.resolve(response)
          : Promise.reject(new Error("pedido extra ao provedor controlado"));
      },
      close: () => undefined,
    };
    const composed = composeSessionTools({
      base,
      home: env.LOHRA_HOME,
      cwd: root,
      environment: env,
      sessions,
      workflowService: service,
      orchestrationHandlers: {},
      visionRunner: transport,
      visionModel: "local",
      supportsVision: false,
    });
    if (tail) {
      composed.registry.overrideHandlers({ workflow_status: workflowStatusHandler(service, tail) });
    }
    if (options.override) composed.registry.overrideHandlers(options.override);
    const runtime = new ConversationRuntime({
      transport,
      repository: new RequestRepository([]),
      idSource: () => session,
      clock: () => now,
      environment: env,
      promptSnapshot: () => hidden,
      toolDefinitions: composed.toolDefinitions,
      toolDispatcher: new RegistryToolDispatcher(composed.dispatch),
      ...(host && { activity: host.conversation }),
      ...(options.canDispatch && { canDispatch: options.canDispatch }),
    });
    return observeTurn(host, session, () =>
      runtime.runTurn({ input: hidden, provider: "openrouter", model: "openai/gpt-4o", cwd: root }),
    );
  };
  return {
    run,
    ledger,
    release,
    requests: () => requests,
    effects: () => readFileSync(ledger, "utf8"),
    durable: () => store.repository.getRunState(runId),
    spend: () => store.repository.getRunSpend(runId),
    runs: () => service.list(),
  };
}
