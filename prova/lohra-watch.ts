import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/lohra-watch-chamadas.test.ts",
    "tests/lohra-watch-delegacoes.test.ts",
    "tests/lohra-watch-eventos-seguros.test.ts",
    "tests/lohra-watch-integracao.test.ts",
    "tests/lohra-watch-leitura-wal.test.ts",
    "tests/lohra-watch-leitura.test.ts",
    "tests/lohra-watch-modelo.test.ts",
    "tests/lohra-watch-registro.test.ts",
    "tests/lohra-watch-workflow-retomada.test.ts",
    "tests/lohra-watch-workflow.test.ts",
    "tests/lohra-watch.test.ts",
    "tests/workflow-watch-events.test.ts",
  ],
} satisfies Declaracao;
