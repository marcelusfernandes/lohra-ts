import { readFileSync } from "node:fs";

import { expect, it } from "vitest";

const { packages } = JSON.parse(
  readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"),
) as { readonly packages: Readonly<Record<string, { readonly version?: string }>> };

it.each([
  { nome: "@isaacs/nonrecursive-glob-match", major: 1, minor: 1, patch: 13 },
  { nome: "@vitest/mocker", major: 4, minor: 1, patch: 12 },
  { nome: "brace-expansion", major: 5, minor: 0, patch: 12 },
  { nome: "minimatch", major: 11, minor: 0, patch: 25 },
  { nome: "source-map-js", major: 1, minor: 2, patch: 2 },
  { nome: "vite", major: 8, minor: 2, patch: 6 },
])(
  "protege o piso de segurança de $nome em todas as resoluções de desenvolvimento (#1067, #1145)",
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

it("restringe o override de minimatch ao parser que ainda exige a série 10 (#1067)", () => {
  const { overrides } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { readonly overrides?: Readonly<Record<string, unknown>> };
  const parser = "@typescript-eslint/typescript-estree";
  expect(overrides?.["minimatch"]).toBeUndefined();
  expect(overrides?.[parser]).toBeUndefined();
  expect(overrides?.[`${parser}@8.68.0`]).toEqual({ minimatch: "^11.0.8" });
  expect(packages[`node_modules/${parser}`]?.version).toBe("8.68.0");
});
