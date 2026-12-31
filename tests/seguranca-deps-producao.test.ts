import { readFileSync } from "node:fs";

import { expect, it } from "vitest";

const { packages } = JSON.parse(
  readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"),
) as { readonly packages: Readonly<Record<string, { readonly version?: string }>> };

it.each([
  { nome: "cross-spawn", major: 7, minor: 1, patch: 1 },
  { nome: "hono", major: 4, minor: 13, patch: 26 },
  { nome: "semver", major: 7, minor: 8, patch: 6 },
  { nome: "ws", major: 8, minor: 23, patch: 4 },
])(
  "protege o piso de segurança de $nome em todas as resoluções (#1062, #1141)",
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
    }
  },
);
