import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/continuacao-sem-pedido.test.ts",
    "tests/chat-resume-notice.test.ts",
    "tests/retomada-antes-do-efeito.test.ts",
    "tests/retomada-segura.test.ts",
    "tests/intencao-antes-do-efeito.test.ts",
  ],
} satisfies Declaracao;
