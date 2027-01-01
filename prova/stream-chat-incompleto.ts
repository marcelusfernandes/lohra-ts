import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/stream-chat-incompleto.test.ts",
    "tests/stream-chat-incompleto-reset.test.ts",
    "tests/stream-chat-incompleto-interrupcao.test.ts",
    "tests/transports-abort-in-flight.test.ts",
    "tests/transports-chat-completions.test.ts",
    "tests/transports-chunked-truncation-partial-delta.test.ts",
    "tests/transports-stream.test.ts",
    "tests/server-clean-eof.test.ts",
    "tests/aceite-chat.test.ts",
    "tests/retomada-segura.test.ts",
    "tests/chat-resposta-truncada.test.ts",
  ],
} satisfies Declaracao;
