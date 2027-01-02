import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/stream-anthropic-incompleto.test.ts",
    "tests/stream-anthropic-incompleto-interrupcao.test.ts",
    "tests/transport-anthropic-messages.test.ts",
    "tests/transports-provider-clients.test.ts",
    "tests/transports-abort-in-flight.test.ts",
    "tests/transports-chunked-truncation-partial-delta.test.ts",
  ],
} satisfies Declaracao;
