// Issue #1226: `--provider` aplica `session_seed` e `context_window_override`
// (`scripts/eval/session.ts`).
import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: ["tests/eval-session-provider.test.ts"],
} satisfies Declaracao;
