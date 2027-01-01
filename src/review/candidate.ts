import { setImmediate } from "node:timers/promises";

import { inventory, materialize, physicalRoot, temporaryAreas } from "./candidate-files.js";
import { gitView } from "./candidate-git.js";
import {
  type Budget,
  type CandidateOptions,
  budget,
  fault,
  fingerprint,
  overlaps,
  pin,
  refuse,
} from "./candidate-policy.js";

export { CandidateError, type CandidateOptions } from "./candidate-policy.js";
export type PreparedCandidate = Awaited<ReturnType<typeof prepareCandidate>>;

// API interna do coletor. Manter o objeto fora do processo avaliado.
// Só receipt se destina ao relatório.
export async function prepareCandidate(options: CandidateOptions) {
  let areas: ReturnType<typeof temporaryAreas> | undefined;
  try {
    const plan = pin(options);
    const b = budget(plan);
    b.remaining();
    const source = physicalRoot(options.source);
    const temp = physicalRoot(options.tempRoot);
    if (temp.dev !== source.dev) refuse("volume");
    if (overlaps(source.path, temp.path) || overlaps(temp.path, source.path)) refuse("overlap");
    const own = temporaryAreas(temp);
    areas = own;
    const view = own.create();
    const git = gitView(source.path, view.path, () => {
      own.check();
      source.verify();
    });
    const { base, index } = await git.snapshot(b);
    source.verify();
    const original = inventory(source, b, true);

    const paths = [...base.files, ...index, ...original.content.files].map((file) => file.path);
    for (const target of plan.scope) {
      if (!paths.some((path) => overlaps(target, path))) refuse("missing");
    }
    const receipt = Object.freeze({
      reference: plan.reference,
      scopeSha256: fingerprint(plan.scope),
      indexSha256: fingerprint(index),
      baseSha256: base.digest,
      candidateSha256: original.content.digest,
      sourceSha256: original.identity,
    });

    async function checkSource(current: Budget) {
      own.check();
      source.verify();
      if (fingerprint(await git.staged(current)) !== receipt.indexSha256) refuse("index-changed");
      if (inventory(source, current, true).identity !== receipt.sourceSha256)
        refuse("source-changed");
    }

    own.check();
    const first = own.create();
    const second = own.create();
    if (first.dev !== source.dev || second.dev !== source.dev) refuse("volume");
    const baseIdentity = materialize(first, base, b);
    const candidateIdentity = materialize(second, original.content, b);

    async function check(current: Budget) {
      await setImmediate();
      await checkSource(current);
      own.check();
      if (
        inventory(first, current).identity !== baseIdentity ||
        inventory(second, current).identity !== candidateIdentity
      )
        refuse("copy-changed");
      current.remaining();
    }
    await check(b);
    return Object.freeze({
      base: first.path,
      candidate: second.path,
      index,
      receipt,
      async verify() {
        try {
          await check(budget(plan));
        } catch (error) {
          throw fault(error);
        }
      },
      cleanup() {
        return Promise.resolve().then(own.clean);
      },
    });
  } catch (error) {
    try {
      areas?.clean();
    } catch {
      throw fault(error, true);
    }
    throw fault(error);
  }
}
