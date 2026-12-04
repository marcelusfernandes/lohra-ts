import type { ProviderProfile } from "./types.js";

/** Preferência da rota já resolvida, antes do fallback próprio de cada comando. */
export function preferredModel(
  profile: Pick<ProviderProfile, "name">,
  environment: Readonly<Record<string, string | undefined>>,
  explicit?: string | null,
): string | undefined {
  if (explicit?.trim()) return explicit;
  const suffix = profile.name.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
  return environment[`LOHRA_MODEL_${suffix}`]?.trim() || undefined;
}
