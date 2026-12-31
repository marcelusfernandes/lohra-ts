import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/aceite-chat.test.ts",
    "tests/retomada-segura.test.ts",
    "tests/cli-arg-validation.test.ts",
    "tests/conversation-envelope.test.ts",
  ],
} satisfies Declaracao;
