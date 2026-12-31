import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/aviso-efeitos-parciais.test.ts",
    "tests/chat-falha-parcial.test.ts",
    "tests/context-notices-overlay.test.ts",
    "tests/conversation-runtime-notices.test.ts",
  ],
} satisfies Declaracao;
