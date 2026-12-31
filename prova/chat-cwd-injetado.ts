// #1157. Chat embutido, ferramentas locais e isolamento das folhas de workflow.
import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/chat-cwd-injetado.test.ts",
    "tests/tools-local.test.ts",
    "tests/raiz-claude-pessoal.test.ts",
    "tests/workflow-sandbox.test.ts",
  ],
} satisfies Declaracao;
