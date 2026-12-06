import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/orchestration-child-runner.test.ts",
    "tests/child-truncation.test.ts",
    "tests/transport-error-kinds.test.ts",
  ],
} satisfies Declaracao;
