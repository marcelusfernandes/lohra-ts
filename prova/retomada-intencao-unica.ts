import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/retomada-intencao-unica.test.ts",
    "tests/intencao-antes-do-efeito.test.ts",
    "tests/retomada-pedido-verificado.test.ts",
    "tests/retomada-segura.test.ts",
    "tests/aviso-efeitos-parciais.test.ts",
    "tests/chat-falha-parcial.test.ts",
    "tests/chat-subscription-refresh.test.ts",
    "tests/prazo-respostas.test.ts",
    "tests/sinais-de-entrega.test.ts",
    "tests/aceite-chat.test.ts",
  ],
} satisfies Declaracao;
