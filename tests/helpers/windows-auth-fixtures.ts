import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { it, onTestFinished } from "vitest";

import { ensureWindowsPrivateDirectory } from "../../src/security/windows-file-protection.js";

// #1019: 19 casos acima de 5 s (pico de 9,7 s com dois workers). Cada lote de
// ACL abre um PowerShell. A margem cobre a concorrência da suíte completa.
export const windowsAuthTimeout = process.platform === "win32" ? 45_000 : undefined;

export function itWithAcl(name: string, run: () => void | Promise<void>): void {
  it(name, run, windowsAuthTimeout);
}

/** A raiz temporária pode chegar como RUNNER~1. Só expandimos o pai já existente. */
export function fixtureRoot(prefix: string): string {
  const parent = process.platform === "win32" ? realpathSync.native(tmpdir()) : tmpdir();
  const root = mkdtempSync(join(parent, prefix));
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

// No runner elevado, um filho criado por mkdir pode pertencer a Administradores
// mesmo herdando uma ACL privada. O Lohra protege cada nível que ainda não existe.
export function privateFixtureDirectory(directory: string): string {
  if (process.platform === "win32") ensureWindowsPrivateDirectory(directory);
  else mkdirSync(directory, { recursive: true });
  return directory;
}
