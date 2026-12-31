import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/modelos-reserva.test.ts",
    "tests/onboarding.test.ts",
    "tests/providers-context-window.test.ts",
    "tests/catalog-pricing.test.ts",
    "tests/modelo-por-provedor.test.ts",
    "tests/chat-codex-default-model.test.ts",
  ],
} satisfies Declaracao;
