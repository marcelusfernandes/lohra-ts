import type Database from "better-sqlite3";

import { AuditRepository } from "../state/audit-repository.js";
import { ApprovalManager } from "../tools/approval.js";
import { macTaskRoot } from "../tools/terminal-macos-command.js";
import { terminalTool } from "../tools/terminal.js";
import { createBuiltinRegistry } from "../tools/builtins.js";
import type { ToolRegistry } from "../tools/registry.js";
import { workflowAuditHandler } from "../workflow/tool.js";

/** Build the registry that is exposed by the public chat composition root.
 * Issue #380: `AuditRepository` used to get no `warning` at all here, so a
 * fence refusal against this registry's own repository was unobservable —
 * defaults to console.warn, matching the same sink `createSessionToolBase`
 * (`session-tools.ts`) and `WorkflowService` itself fall back to. */
export function createChatToolRegistry(
  database: Database.Database,
  environment: Readonly<Record<string, string | undefined>>,
  warning: (message: string) => void = (message) => {
    console.warn(message);
  },
): ToolRegistry {
  const auditRepository = new AuditRepository(database, { environment, warning });
  return createBuiltinRegistry({
    workflow_audit: workflowAuditHandler(auditRepository),
  });
}

function createFailSafeChatToolRegistry(
  database: Database.Database,
  environment: Readonly<Record<string, string | undefined>>,
): ToolRegistry {
  void database;
  void environment;
  return createBuiltinRegistry();
}

export const CHAT_TOOL_REGISTRY_FACTORIES = Object.freeze({
  public: createChatToolRegistry,
  failSafe: createFailSafeChatToolRegistry,
});

// A opção só existe neste registro, compartilhado com os filhos da tarefa.
// Os únicos argumentos do modelo que chegam ao executor são command e cwd.
export function prepareChatTerminal(flags: ReadonlyMap<string, string | true>, cwd: string) {
  const raw = flags.get("--terminal-mac-timeout");
  if (!flags.has("--terminal-mac")) {
    if (raw !== undefined) throw new Error("--terminal-mac-timeout requires --terminal-mac");
    return undefined;
  }
  const seconds = raw === undefined ? 30 : Number(raw);
  if (raw === true || !Number.isInteger(seconds) || seconds < 1 || seconds > 30)
    throw new Error("--terminal-mac-timeout must be an integer from 1 to 30 seconds");
  const mac = Object.freeze({ ...macTaskRoot(cwd), timeoutMs: seconds * 1000 });
  const approvalManager = new ApprovalManager();
  return {
    approvalManager,
    install(registry: ToolRegistry, parentSignal: () => AbortSignal | null) {
      registry.register({
        name: "terminal",
        toolset: "terminal",
        schema: {
          description: `Run /bin/sh on macOS. Writes only inside the task directory, no network. Fixed ${String(seconds)}s deadline. Returns stdout and stderr (50,000 bytes each) and exit code. Dangerous-command refusals are final. Report them without retrying.`,
          parameters: {
            type: "object",
            properties: {
              command: { type: "string", description: "Shell command" },
              cwd: {
                type: "string",
                description: "Working directory within the task (defaults to its root)",
              },
            },
            required: ["command"],
          },
        },
        handler(args, context) {
          const parent = parentSignal();
          const child = context?.signal;
          const signal =
            child instanceof AbortSignal && parent && child !== parent
              ? AbortSignal.any([parent, child])
              : parent;
          if (!signal) throw new Error("missing chat cancellation signal");
          return terminalTool(args, { approvalManager, signal, mac });
        },
      });
    },
  };
}
