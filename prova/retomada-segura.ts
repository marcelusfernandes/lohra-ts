import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/retomada-segura.test.ts",
    "tests/aviso-efeitos-parciais.test.ts",
    "tests/chat-cancelado-efeitos.test.ts",
    "tests/chat-falha-parcial.test.ts",
    "tests/chat-resposta-truncada.test.ts",
    "tests/state-schema.test.ts",
    "tests/learn-curation.test.ts",
  ],
} satisfies Declaracao;
