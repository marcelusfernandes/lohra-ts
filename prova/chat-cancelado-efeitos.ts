// #1147. Cancelamento em voo, separação dos consumos e cancelamento antes do envio.
import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/chat-cancelado-efeitos.test.ts",
    "tests/conversation-runtime-abort-forms.test.ts",
    "tests/orchestration-child-runner-abort.test.ts",
  ],
} satisfies Declaracao;
