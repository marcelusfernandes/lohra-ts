import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/doctor-codex-model.test.ts",
    "tests/onboarding-provider-selection.test.ts",
    "tests/auth-cli.test.ts",
    "tests/cli-doctor.test.ts",
    "tests/cli-init-terminal.test.ts",
    "tests/chat-codex-default-model.test.ts",
  ],
} satisfies Declaracao;
