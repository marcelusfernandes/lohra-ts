type Fields = Readonly<Record<string, unknown>>;
export type PreparedDeliveryChecks = readonly Readonly<{
  node: string;
  field: string;
  matches: (actual: unknown) => boolean;
}>[];

export function prepareDeliveryChecks(
  _raw: unknown,
  _args: Fields,
  _hasNode: (node: string) => boolean,
): PreparedDeliveryChecks | null {
  throw new Error("not implemented: prepareDeliveryChecks");
}

export function verifyDeliveryChecks(
  _plan: PreparedDeliveryChecks,
  _outputs: Fields,
): string | null {
  throw new Error("not implemented: verifyDeliveryChecks");
}
