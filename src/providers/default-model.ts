import type { ProviderProfile } from "./types.js";

/** Preferência da rota já resolvida, antes do fallback próprio de cada comando. */
export function preferredModel(
  _profile: Pick<ProviderProfile, "name">,
  _environment: Readonly<Record<string, string | undefined>>,
  _explicit?: string | null,
): string | undefined {
  throw new Error("preferência de modelo pendente");
}
