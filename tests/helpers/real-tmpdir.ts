import { tmpdir } from "node:os";

export function realTmpdir(_platform: NodeJS.Platform = process.platform): string {
  return tmpdir();
}
