import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/intencao-sob-posse.test.ts",
    "tests/state-migrations.test.ts",
    "tests/consultar-pendencias.test.ts",
    "tests/retomada-segura.test.ts",
    "tests/retomada-pedido-verificado.test.ts",
  ],
} satisfies Declaracao;
