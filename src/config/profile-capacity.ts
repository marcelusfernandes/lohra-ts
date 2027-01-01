export const MAX_PROFILE_CAPACITY = 64;

function validLimit(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_PROFILE_CAPACITY
  ) {
    throw new Error("CAPACITY_LIMIT_INVALID");
  }
  return value;
}

/**
 * Somente o host fornece o valor explícito do perfil. Ausência mantém os
 * limites locais. Sem registro anterior ainda não há acordo para comparar.
 */
export function resolveProfileCapacity(
  configured: unknown,
  recorded?: number | null,
): number | null {
  const limit = configured === undefined ? null : validLimit(configured);
  if (recorded !== undefined) {
    const agreed = recorded === null ? null : validLimit(recorded);
    if (limit !== agreed) throw new Error("CAPACITY_LIMIT_CONFLICT");
  }
  return limit;
}
