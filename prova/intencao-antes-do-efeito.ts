import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/intencao-antes-do-efeito.test.ts",
    "tests/intencao-sob-posse.test.ts",
    "tests/retomada-pedido-verificado.test.ts",
    "tests/retomada-segura.test.ts",
    "tests/aceite-chat.test.ts",
    "tests/aceite-comando.test.ts",
  ],
} satisfies Declaracao;
