// Issue #1127: no macOS `os.tmpdir()` é simbólico (`/var` -> `/private/var`).
// `realTmpdir()` resolve o link em POSIX e deixa o caminho Windows intacto;
// os testes de caminho passam a criar seus diretórios a partir dele.
import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/real-tmpdir.test.ts",
    "tests/npm-windows-prepare.test.ts",
    "tests/cli-init-terminal.test.ts",
    "tests/onboarding.test.ts",
    "tests/pack-check.test.ts",
    "tests/eval-session-internals.test.ts",
    "tests/mutations-all-npm.test.ts",
    "tests/npm-portable.test.ts",
  ],
} satisfies Declaracao;
