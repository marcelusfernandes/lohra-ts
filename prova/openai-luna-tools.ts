import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/openai-luna-tools.test.ts",
    "tests/modelos-reserva.test.ts",
    "tests/providers-context-window.test.ts",
    "tests/chat-codex-default-model.test.ts",
    "tests/transport-chat-completions.test.ts",
    "tests/chat-resposta-truncada.test.ts",
  ],
} satisfies Declaracao;
