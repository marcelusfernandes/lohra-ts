// #1063: o contrato do job é local e independe da disponibilidade do registry.
import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: ["tests/ci-auditoria-deps-producao.test.ts"],
} satisfies Declaracao;
