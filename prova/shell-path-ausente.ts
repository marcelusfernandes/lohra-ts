// Issue #1132: com PATH ausente a verificação do shell POSIX usa a busca padrão
// da plataforma (macOS `/usr/bin:/bin`, glibc `/bin:/usr/bin`), como o
// execvp(3); com PATH definido, restrito ou vazio, nenhum diretório é acrescentado.
import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: ["tests/terminal-shell-path.test.ts"],
} satisfies Declaracao;
