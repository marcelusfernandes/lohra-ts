import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/auth-cli.test.ts",
    "tests/auth-core.test.ts",
    "tests/chat-codex-default-model.test.ts",
    "tests/chat-subscription-provider-flag.test.ts",
    "tests/chat-subscription-refresh.test.ts",
    "tests/cli-doctor.test.ts",
    "tests/client-pool-codex-default-model.test.ts",
    "tests/dashboard-subscription-provider-flag.test.ts",
    "tests/onboarding-provider-selection.test.ts",
    "tests/onboarding.test.ts",
    "tests/profile-inherits-auth.test.ts",
    "tests/gateway/dashboard-command.test.ts",
  ],
} satisfies Declaracao;
