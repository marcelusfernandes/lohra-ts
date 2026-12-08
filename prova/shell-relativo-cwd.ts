// Issue #1131: a verificação do shell POSIX resolve caminhos relativos e
// diretórios relativos/vazios do PATH a partir da pasta do filho (a que o
// node-pty usa no chdir antes do execvp), não da do processo pai.
import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: ["tests/terminal-shell-cwd.test.ts", "tests/terminal-shell-ausente.test.ts"],
} satisfies Declaracao;
