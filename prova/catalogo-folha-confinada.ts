import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/workflow-sandbox-terminal.test.ts",
    "tests/workflow-sandbox-refusals.test.ts",
    "tests/child-tool-less.test.ts",
  ],
} satisfies Declaracao;
