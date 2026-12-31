export const START_MS = 7_000;
// Depois de READY o processo ainda carrega o módulo nativo e tenta a guarda de 2.000 ms.
export const RESULT_MS = 10_000;
export const CLOSE_MS = 4_000;
// O detentor precisa sobreviver ao ciclo inteiro do concorrente, com margem para a liberação.
export const RELEASE_MS = START_MS + RESULT_MS + CLOSE_MS + 4_000;

export function reportGuardResult(code: string): void {
  process.stdout.write(`GUARD_RESULT ${code}\n`);
}
