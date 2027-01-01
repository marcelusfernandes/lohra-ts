// Implementações das rotas que não são usadas pelo Watch.
export { promptSelect } from "./terminal-select.js";
export { TerminalInputError, terminalInput } from "./terminal-io.js";
export { resolvePaths, resolveCodexHome } from "../config/paths.js";
export { applyEnvFile } from "../config/env-file.js";
export { runModels } from "../commands/models.js";
export { runLearn } from "../commands/learn.js";
export { runTiers } from "../commands/tiers.js";
export { runAuth } from "../commands/auth.js";
export { runChat } from "../commands/chat.js";
export { runCron } from "../commands/cron.js";
export { runServe } from "../commands/serve.js";
export { runWorkflowCommand } from "../commands/workflow.js";
export { runDashboard } from "../commands/dashboard.js";
export { runUpdate } from "../commands/update.js";
export { runSkills } from "../commands/skills.js";
export { resolveCodexDefaultModel } from "../auth/codex.js";
export { subscriptionActive } from "../auth/credentials.js";
export { runDoctor, runPendingEffects } from "../doctor/index.js";
export { buildEnvironment, probeOllamaDown } from "../doctor/snapshot.js";
export { runProfile } from "../onboarding/profiles.js";
export {
  CLIENT_SELECTION_HINT,
  CLIENT_SELECTION_TITLE,
  clientsFromLine,
} from "../onboarding/client-selection.js";
export { promptInitDefault, promptInitProviders } from "../onboarding/provider-selection.js";
export { Prompter, runInit } from "../onboarding/wizard.js";
export { readExportable, writeExportable } from "../skills/export.js";
