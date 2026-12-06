import { readFileSync } from "node:fs";

import { expect, it } from "vitest";

const { packages } = JSON.parse(
  readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"),
) as { readonly packages: Readonly<Record<string, { readonly version?: string }>> };

it.each([
  { nome: "@vitest/mocker", major: 4, minor: 1, patch: 12 },
  { nome: "brace-expansion", major: 5, minor: 0, patch: 12 },
  { nome: "minimatch", major: 11, minor: 0, patch: 8 },
  { nome: "source-map-js", major: 1, minor: 2, patch: 2 },
  { nome: "vite", major: 8, minor: 2, patch: 4 },
])(
  "protege o piso de segurança de $nome em todas as resoluções de desenvolvimento (#1067)",
  ({ nome, major, minor, patch }) => {
    const raiz = `node_modules/${nome}`;
    expect(packages[raiz], raiz).toBeDefined();

    for (const [caminho, pacote] of Object.entries(packages)) {
      if (caminho !== raiz && !caminho.endsWith(`/${raiz}`)) continue;
      const versao = pacote.version ?? "";
      expect(versao, caminho).toMatch(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u);
      const [maior, menor, correcao] = versao.split(".").map(Number);
      expect(maior, caminho).toBe(major);
      expect(menor, caminho).toBeGreaterThanOrEqual(minor);
      if (menor === minor) expect(correcao, caminho).toBeGreaterThanOrEqual(patch);
      // A correção do Vite 8.2.4 só chegou à série seguinte em 8.3.3.
      if (nome === "vite" && menor === 3) expect(correcao, caminho).toBeGreaterThanOrEqual(3);
    }
  },
);
