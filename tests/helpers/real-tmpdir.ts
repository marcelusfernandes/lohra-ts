import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";

/**
 * Diretório temporário canônico para testes que comparam `cwd` ou passam por
 * guard de caminho. No macOS `tmpdir()` é `/var/folders/...` e `/var` é link
 * simbólico para `/private/var`. Em win32 devolve `tmpdir()` sem transformação:
 * resolver o caminho pode expandir nomes 8.3 e mudar o que os testes Windows
 * comparam hoje.
 */
export function realTmpdir(platform: NodeJS.Platform = process.platform): string {
  const raw = tmpdir();
  return platform === "win32" ? raw : realpathSync(raw);
}
