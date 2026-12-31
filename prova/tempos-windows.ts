import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/chat-resume-notice.test.ts",
    "tests/cron-store-cross-process.test.ts",
    "tests/state-migrations.test.ts",
  ],
} satisfies Declaracao;
