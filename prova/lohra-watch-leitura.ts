// #1320 — leitores de perfil em processos independentes.
import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: ["tests/lohra-watch-leitura.test.ts", "tests/lohra-watch-leitura-wal.test.ts"],
} satisfies Declaracao;
