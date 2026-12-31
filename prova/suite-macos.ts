import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/ci-checks-macos.test.ts",
    "tests/ci-node-unico.test.ts",
    "tests/ci-pack-check-job.test.ts",
  ],
} satisfies Declaracao;
