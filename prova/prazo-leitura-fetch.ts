import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/prazo-leitura-fetch.test.ts",
    "tests/transports-abort-in-flight.test.ts",
    "tests/transports-client.test.ts",
    "tests/diagnostico-limite-resposta.test.ts",
  ],
} satisfies Declaracao;
