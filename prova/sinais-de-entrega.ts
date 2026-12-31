import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/sinais-de-entrega.test.ts",
    "tests/aceite-chat.test.ts",
    "tests/chat-falha-parcial.test.ts",
    "tests/chat-resposta-truncada.test.ts",
    "tests/conversation-envelope.test.ts",
    "tests/retomada-segura.test.ts",
  ],
} satisfies Declaracao;
