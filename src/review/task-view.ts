import { createHash, randomUUID } from "node:crypto";

import { inventory, physicalRoot } from "./candidate-files.js";
import { budget, fingerprint, pin } from "./candidate-policy.js";
import {
  deny,
  text,
  type Comparison,
  type Line,
  type Proof,
  type TaskReviewView,
} from "./task-contract.js";
import type { admit } from "./task-delivery.js";

type Plan = ReturnType<typeof admit>;
const maxBytes = 16 * 1024;

function lines(bytes: Buffer) {
  if (bytes.length > maxBytes) deny("material");
  const content = bytes.toString("utf8");
  if (!text(content, maxBytes)) deny("material");
  const result = content.split("\n");
  if (result.at(-1) === "") result.pop();
  if (result.length > 512) deny("material");
  return result;
}

// Subsequência comum máxima. Os limites valem antes de alocar a tabela.
// O trecho entre duas mudanças pode conter informação fora do pedido.
function diff(a: string[], b: string[]) {
  const width = b.length + 1;
  const common = new Uint16Array((a.length + 1) * width);
  const length = (i: number, j: number) => common[i * width + j] ?? 0;
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i * width + j] =
        a[i] === b[j] ? 1 + length(i + 1, j + 1) : Math.max(length(i + 1, j), length(i, j + 1));
    }
  }
  const before: Line[] = [];
  const after: Line[] = [];
  let i = 0,
    j = 0;
  while (i < a.length || j < b.length) {
    const left = a[i],
      right = b[j];
    if (left === right) {
      i++;
      j++;
    } else if (
      left !== undefined &&
      (right === undefined || length(i + 1, j) >= length(i, j + 1))
    ) {
      before.push(Object.freeze({ line: i + 1, text: left }));
      i++;
    } else if (right !== undefined) {
      after.push(Object.freeze({ line: j + 1, text: right }));
      j++;
    }
  }
  if (!after.some((row) => row.text.trim())) deny("material");
  return { before: Object.freeze(before), after: Object.freeze(after) };
}

// O host precisa autorizar texto sem segredos. Esta segunda barreira cobre
// caminhos locais e a reprodução literal das duas respostas reservadas.
function allowed(value: string, plan: Plan) {
  const { source, tempRoot, control } = plan.auth.comparison;
  if (
    [source, tempRoot, control.expected.trim(), control.defective.trim()].some((s) =>
      value.includes(s),
    ) ||
    /(?:^|[^\p{L}\p{N}_./])\/(?![/*\s])|[A-Za-z]:[\\/]|\\\\|\/(?:Users|private|var|tmp|home|Volumes)\//u.test(
      value,
    )
  )
    deny("material");
}

export function material(plan: Plan, job: Comparison) {
  const { path, request, comparison } = plan.auth;
  const policy = pin(comparison);
  function load(root: string) {
    const { content } = inventory(physicalRoot(root), budget(policy));
    const file = content.files.find((row) => row.path === path);
    if (
      !file ||
      content.files.length !== 2 ||
      !content.files.some((row) => row.path === plan.driver)
    )
      deny("material");
    return { file, digest: content.digest };
  }
  const base = load(job.base);
  const candidate = load(job.candidate);
  if (createHash("sha256").update(candidate.file.bytes).digest("hex") !== plan.sha256)
    deny("delivery");
  if (base.file.mode !== candidate.file.mode) deny("material");
  const { before, after } = diff(lines(base.file.bytes), lines(candidate.file.bytes));
  for (const value of [
    request,
    path,
    before.map((r) => r.text).join("\n"),
    after.map((r) => r.text).join("\n"),
  ])
    allowed(value, plan);
  return (proof: Proof): TaskReviewView => {
    const { inputs } = proof;
    if (
      inputs.reference !== plan.auth.reference ||
      inputs.baseSha256 !== base.digest ||
      inputs.candidateSha256 !== candidate.digest ||
      inputs.scopeSha256 !== fingerprint(policy.scope)
    )
      deny("proof");
    // O identificador é específico desta rodada, mesmo para bytes e recibos idênticos.
    const version = fingerprint([
      "task-v1",
      randomUUID(),
      request,
      path,
      plan.auth.checksum,
      proof.authorizationSha256,
      inputs,
    ]);
    const observation = Object.freeze({
      id: fingerprint([version, proof.commandSha256]),
      changed: proof.base.status !== proof.candidate.status,
    });
    const view = Object.freeze({ version, request, path, before, after, observation });
    if (Buffer.byteLength(JSON.stringify(view)) > maxBytes) deny("material");
    return view;
  };
}
