// Issue #1128: shell ausente ou não executável no POSIX falha com causa
// (`could not run command: <shell>: <causa>`) antes do spawn, em vez de
// `exit_code: 1` mudo no macOS (spawn-helper do node-pty não imprime nada).
import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: [
    "tests/terminal-shell-ausente.test.ts",
    "tests/windows-terminal-exec.test.ts",
    "tests/windows-terminal-lifecycle.test.ts",
  ],
} satisfies Declaracao;
