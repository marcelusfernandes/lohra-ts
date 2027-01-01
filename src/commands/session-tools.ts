import type Database from "better-sqlite3";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { ModelTransport } from "../conversation/index.js";
import { findProjectRoot } from "../context/discovery.js";
import { CronStore } from "../cron/store.js";
import { CronTool } from "../cron/tool.js";
import { createLearnToolHandler, currentLearnSessionId } from "../learn/index.js";
import { createMediaBindings, type ImageGenerationPort } from "../media/index.js";
import { MemoryStore } from "../memory/index.js";
import type { Ownership, SessionRepository } from "../state/index.js";
import { AuditRepository, NoticesRepository, WorkflowRepository } from "../state/index.js";
import { SkillStore } from "../skills/index.js";
import {
  createBuiltinRegistry,
  ListModelsTool,
  MemoryTool,
  SessionSearchTool,
  SkillTool,
  type ToolDefinition,
  type ToolHandler,
  type ToolRegistry,
} from "../tools/index.js";
import { builtin } from "../tools/tool-activity.js";
import type { WorkflowService } from "../workflow/index.js";
import { OPERATOR_POLICY_FILE } from "../workflow/service.js";
import { loadPolicy } from "../workflow/sandbox.js";
import {
  workflowAuditHandler,
  workflowTemplatesHandler,
  workflowToolHandlers,
} from "../workflow/index.js";
// Issue #401: not re-exported by `../workflow/index.js` — same convention
// `chat.ts` already follows for `WorkflowLiveTail` (`live-tail.ts`).
import { createNoticesSink, type NoticesSink } from "../workflow/notices-sink.js";
// Issue #402: same convention — `workflowNoticesHandler`/`workflowNoticesAckHandler`
// live in their own module (`notices-tool.ts`, not `tool.ts`), not re-exported.
import { workflowNoticesAckHandler, workflowNoticesHandler } from "../workflow/notices-tool.js";
// Issue #425: same convention — `workflowLeafReadHandler` lives in its own
// module (`leaf-read-tool.ts`, not `tool.ts`), not re-exported.
import { workflowLeafReadHandler } from "../workflow/leaf-read-tool.js";
// Issue #424: same convention — `workflowSteerHandler` lives in its own
// module (`steer-tool.ts`, not `tool.ts`), not re-exported.
import { workflowSteerHandler } from "../workflow/steer-tool.js";
// Issue #462: same convention — `workflowPreviewHandler` lives in its own
// module (`cache-preview.ts`, not `tool.ts`), not re-exported.
import { workflowPreviewHandler } from "../workflow/cache-preview.js";
// Issue #464: `templateLoader` — same production loader `WorkflowService`
// (`chat.ts`/`dashboard.ts`) resolves nested `workflow` nodes with.
import { templateLoader } from "../workflow/templates.js";
// Issue #970: same convention — `workflowSaveHandler` lives in its own module.
import { workflowSaveHandler } from "../workflow/template-save.js";
import { readTemplateStats } from "../workflow/template-stats.js";

export interface SessionToolBase {
  readonly registry: ToolRegistry;
  readonly auditRepository: AuditRepository;
  /** The ONE notices sink this process builds (issue #401) — every other
   * composition-root wiring (`WorkflowService.onWarning`, `AuditTrail`,
   * `WorkflowLiveTail`, the ownership store's `StateWarning` sink) reuses
   * THIS instance, never a second one. */
  readonly noticesSink: NoticesSink;
  /** Issue #426 (3ª emenda): the SAME repository `noticesSink` and
   * `workflow_notices` already read/write — exposed so the caller can also
   * hand it to `productionOwnershipStore(db, { notices })`, the one seam a
   * route fault's durable notice needs and this process had never wired. */
  readonly noticesRepository: NoticesRepository;
  /** Issue #462: the SAME connection `createSessionToolBase` already holds
   * — `composeSessionTools` needs it (plus `options.home`, already its own)
   * to register `workflow_preview` without a second connection. */
  readonly database: Database.Database;
}

export interface SessionToolComposition {
  readonly registry: ToolRegistry;
  readonly dispatch: ToolRegistry["dispatch"];
  readonly toolDefinitions: readonly ToolDefinition[];
  readonly toolNames: readonly string[];
}

export function createSessionToolBase(
  database: Database.Database,
  environment: Readonly<Record<string, string | undefined>>,
  options: {
    // Issue #401: resolves the CURRENT ownership for a `StateWarning`'s
    // run — the caller (chat.ts, dashboard.ts) is the one that ends up
    // holding the ownership store, built AFTER this factory returns, so
    // this is a lazy forward-reference, not a value.
    readonly ownership?: (runId: string) => Ownership | null;
  } = {},
): SessionToolBase {
  // Issue #400/#401: its OWN `warning` stays the default no-op — wiring it
  // to `noticesSink.warn` would recurse (a refused notice would warn,
  // which would append, which would refuse, …); wiring it to
  // `console.warn` directly would add a stderr line this sink's own
  // `warn()` already prints once, doubling it and breaking the
  // byte-fixed assertion (`src/gateway/failure-log.ts:4-10`). `dropped`
  // in `stats()` is the observability for an append this repository
  // itself refuses.
  const noticesRepository = new NoticesRepository(database);
  const noticesSink = createNoticesSink({
    repository: noticesRepository,
    ...(options.ownership === undefined ? {} : { ownership: options.ownership }),
    fallback: (message: string): void => {
      console.warn(message);
    },
  });
  // Issue #380: production roots (chat.ts, dashboard.ts) pass the same
  // sink WorkflowService itself falls back to, so a fence refusal on the
  // audit trail is exactly as observable as one on the ownership store —
  // the prior default here was `() => undefined`, and "recusa nunca
  // silenciosa" (#368) only held for tests with a sink injected. Issue
  // #401 unifies that sink into `noticesSink.warn`: still calls
  // `console.warn` (via `noticesSink`'s own fallback) exactly once per
  // warning, now ALSO recorded durably.
  const auditRepository = new AuditRepository(database, {
    environment,
    warning: noticesSink.warn,
  });
  const registry = createBuiltinRegistry({
    workflow_audit: workflowAuditHandler(auditRepository),
    workflow_notices: workflowNoticesHandler(noticesRepository),
    workflow_notices_ack: workflowNoticesAckHandler(noticesRepository),
    workflow_leaf_read: workflowLeafReadHandler(database, auditRepository),
  });
  return Object.freeze({ registry, auditRepository, noticesSink, noticesRepository, database });
}

export function composeSessionTools(options: {
  readonly base: SessionToolBase;
  readonly home: string;
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly sessions: SessionRepository;
  readonly workflowService: WorkflowService;
  readonly orchestrationHandlers: Readonly<Record<string, ToolHandler>>;
  readonly visionRunner: ModelTransport;
  readonly imageGenerator?: ImageGenerationPort;
  readonly visionModel: string;
  readonly imageModel?: string;
  readonly supportsVision: boolean;
  /** The turn's own session. When omitted, only a session bound on this
   * async path (`runWithLearnSession`) is used — never "whichever root
   * session was created last". */
  readonly learnSessionId?: () => string | null;
}): SessionToolComposition {
  const memoryTool = new MemoryTool(new MemoryStore(options.home));
  const builtinSkills = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../assets/skills/workflow-authoring",
  );
  const skillTool = new SkillTool(
    new SkillStore(options.home, [join(options.cwd, ".claude", "skills")], [builtinSkills]),
    // Issue #642: a origem de uma skill precisa ser julgada pela raiz da
    // SESSÃO (`options.cwd`, o cwd que esta composição recebeu), nunca a do
    // PROCESSO — `isUntrustedSkill` caía em `findProjectRoot(process.cwd())`
    // por padrão, que diverge de `options.cwd` em qualquer embedder ou eval
    // que passe um cwd de sessão diferente do processo real.
    { projectRoot: findProjectRoot(options.cwd) },
  );
  const listModels = new ListModelsTool(options.home, options.environment);
  const cronTool = new CronTool(new CronStore(options.home));
  const imageGenerator: ImageGenerationPort = options.imageGenerator ?? {
    generate: () => Promise.reject(new Error("image generation is unavailable for this provider")),
  };
  const media = createMediaBindings({
    baseDispatch: options.base.registry.dispatch.bind(options.base.registry),
    localRoot: options.cwd,
    outDir: join(options.home, "images"),
    visionRunner: options.visionRunner,
    imageGenerator,
    visionModel: options.visionModel,
    ...(options.imageModel === undefined ? {} : { imageModel: options.imageModel }),
    supportsVision: options.supportsVision,
  });
  const sessionId = () => {
    const bound = options.learnSessionId?.() ?? null;
    return bound !== null && bound.length > 0 ? bound : currentLearnSessionId();
  };
  options.base.registry.overrideHandlers({
    memory: (args) => memoryTool.handle(args),
    skill_view: builtin("builtin", (args) => skillTool.view(args)),
    skill_manage: builtin("builtin", (args) => skillTool.manage(args)),
    session_search: (args) => new SessionSearchTool(options.sessions).handle(args),
    list_models: (args) => listModels.handle(args),
    cronjob: (args) => cronTool.handle(args),
    ...workflowToolHandlers(options.workflowService, options.base.auditRepository),
    // Issue #424: needs the live `WorkflowService` (`liveRuntimeOf`), only
    // built here — same reason `workflow_leaf_read` above is early but
    // this one is not.
    workflow_steer: workflowSteerHandler(options.workflowService, options.base.auditRepository),
    // Issue #462/#484: needs `options.home` (the operator tier map) — only
    // available here, unlike `workflow_leaf_read`. `loader` is the SAME
    // `templateLoader(options.home)` #464 wired into `WorkflowService`
    // (`chat.ts`/`dashboard.ts`) — a nested `workflow` node by `ref` now
    // previews as `nested`, matching what a real resume would do, instead
    // of `unknown`.
    workflow_preview: workflowPreviewHandler(
      options.base.database,
      options.home,
      templateLoader(options.home),
      (runId) => {
        const id = sessionId();
        if (id === null || !options.sessions.getSession(id)) return null;
        // Read the live restriction through its existing admission check.
        // The callback answers locally without invoking any tool handler.
        const allowed = options.workflowService.leafToolDispatch(runId, () => "ok");
        const tainted =
          allowed("read_file", { path: options.workflowService.workingRootFor(runId) }) !== "ok";
        return {
          sessionId: id,
          home: options.home,
          policy: loadPolicy(join(options.home, OPERATOR_POLICY_FILE)),
          toolNames: options.base.registry.getDefinitions().map((entry) => entry.function.name),
          tainted,
        };
      },
    ),
    // Issue #464: needs `options.home` (the operator template library root)
    // — same reason `workflow_preview` above is registered here rather than
    // in `createSessionToolBase`.
    // Issue #973: + the per-template scoreboard from the same state database.
    workflow_templates: builtin(
      "builtin",
      workflowTemplatesHandler(options.home, () =>
        readTemplateStats(new WorkflowRepository(options.base.database)),
      ),
    ),
    // Issue #970: writes into the SAME library `workflow_templates` reads,
    // from the durable row of a run the live service knows.
    workflow_save: workflowSaveHandler(
      options.home,
      (runId) => options.workflowService.durableRun(runId),
      templateLoader(options.home),
    ),
    // Issue #1009: the per-session inbox. The caller's getter wins (chat's
    // one id). Otherwise the id bound around this turn, so two dashboard
    // sessions do not share a box.
    learn: createLearnToolHandler({
      home: options.home,
      sessionId,
    }),
    ...options.orchestrationHandlers,
    ...media.handlers,
  });
  const toolDefinitions = options.base.registry.getDefinitions();
  return Object.freeze({
    registry: options.base.registry,
    dispatch: options.base.registry.dispatch.bind(options.base.registry),
    toolDefinitions,
    toolNames: Object.freeze(toolDefinitions.map((entry) => entry.function.name)),
  });
}
