import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/openrouter-sessions.test.ts",
    "tests/openrouter-sessions-dashboard.test.ts",
    "tests/conversation-runtime.test.ts",
    "tests/conversation-runtime-aux.test.ts",
    "tests/conversation-runtime-streaming.test.ts",
    "tests/transports-chat-completions.test.ts",
    "tests/transports-client.test.ts",
    "tests/gateway/ws-connection.test.ts",
  ],
} satisfies Declaracao;
