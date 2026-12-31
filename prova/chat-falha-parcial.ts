// #1139: falha na primeira chamada e após escrita e leitura reais em diretório temporário.
import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: ["tests/chat-falha-parcial.test.ts"],
} satisfies Declaracao;
