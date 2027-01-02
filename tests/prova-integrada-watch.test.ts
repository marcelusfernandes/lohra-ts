import { readdirSync } from "node:fs";
import { expect, it } from "vitest";

import watch from "../prova/lohra-watch.js";

it("declara uma vez cada teste do Watch na prova integrada", () => {
  const existentes = readdirSync(new URL(".", import.meta.url), { withFileTypes: true })
    .filter((arquivo) => arquivo.isFile() && /^lohra-watch.*\.test\.ts$/.test(arquivo.name))
    .map((arquivo) => `tests/${arquivo.name}`)
    .sort();
  const declarados = watch.unit.filter((caminho) =>
    /^tests\/lohra-watch.*\.test\.ts$/.test(caminho),
  );

  expect(declarados.sort()).toEqual(existentes);
});

it("preserva a prova de compatibilidade do monitor de workflow uma vez", () => {
  const compatibilidade = "tests/workflow-watch-events.test.ts";

  expect(watch.unit.filter((caminho) => caminho === compatibilidade)).toEqual([compatibilidade]);
});
