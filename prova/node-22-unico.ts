// Issue #1054: Node 22 como única versão suportada — `engines.node` >=22,
// matrizes de CI com um só valor (o check obrigatório segue `checks (22)`),
// `npm run doutor` recusando Node 20 e `scripts/github/ruleset.sh` sem
// `checks (20)`. Os testes pinam a forma dos workflows, não os executam.
import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/ci-node-unico.test.ts",
    "tests/ci-pack-check-job.test.ts",
    "tests/ci-windows-checks.test.ts",
    "tests/ci-windows-consumer.test.ts",
    "tests/doutor.test.ts",
    "tests/t22-closeout.test.ts",
  ],
} satisfies Declaracao;
