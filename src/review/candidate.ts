export class CandidateError extends Error {}
export async function prepareCandidate(_options: unknown): Promise<never> {
  await Promise.resolve();
  throw new Error("not implemented: prepareCandidate");
}
