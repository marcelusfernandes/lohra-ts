import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/tiers-suggest.test.ts",
    "tests/workflow-tiers.test.ts",
    "tests/cli-arg-validation.test.ts",
    "tests/builtin-definitions-budget.test.ts",
  ],
} satisfies Declaracao;
