import { resolve } from "node:path";
import { isDeepStrictEqual, types } from "node:util";

import { durableFromRow } from "../workflow/durable-view.js";
import { currentVersion } from "../workflow/delivery-write.js";
import { digest, isRecord, readDecision } from "../workflow/resume-identity-json.js";
import { validateSpec } from "../workflow/schema.js";
import { isValidationError } from "../workflow/types.js";
import { authorize } from "./candidate-control.js";
import { deny, record, text, type TaskAuthorization } from "./task-contract.js";

const used = new WeakSet<object>();
const fields = [
  "request",
  "path",
  "node",
  "runId",
  "checksum",
  "reference",
  "comparison",
  "readRun",
  "effects",
  "timeoutMs",
];
const comparisonFields = [
  "source",
  "tempRoot",
  "scope",
  "reference",
  "command",
  "timeoutMs",
  "control",
];

function checked(auth: TaskAuthorization) {
  if (
    !record(auth, fields) ||
    !text(auth.request, 2048) ||
    !text(auth.path, 512) ||
    !text(auth.runId, 256) ||
    !text(auth.node, 64) ||
    !text(auth.checksum, 64) ||
    !text(auth.reference, 40) ||
    typeof auth.readRun !== "function" ||
    typeof auth.effects !== "function" ||
    !Number.isSafeInteger(auth.timeoutMs) ||
    auth.timeoutMs < 1 ||
    auth.timeoutMs > 60000
  )
    deny("authorization");
  const c = auth.comparison;
  if (
    !record(c, comparisonFields, ["limits", "signal"]) ||
    !record(c.control, ["expected", "defective"]) ||
    (c.limits !== undefined &&
      !record(c.limits, [], ["maxFiles", "maxFileBytes", "maxBytes", "timeoutMs"])) ||
    (c.signal !== undefined && !(c.signal instanceof AbortSignal)) ||
    c.source !== process.cwd() ||
    typeof c.tempRoot !== "string" ||
    types.isProxy(c.scope) ||
    !Array.isArray(c.scope) ||
    c.scope.length !== 2 ||
    Reflect.ownKeys(c.scope).length !== 3 ||
    !["0", "1"].every(
      (k) => typeof Object.getOwnPropertyDescriptor(c.scope, k)?.value === "string",
    ) ||
    c.reference !== auth.reference
  )
    deny("authorization");
  // A única entrada executável é o programa autorizado e fixado pela M06.
  const { driver, scope } = authorize(c);
  if (driver === auth.path || !scope.includes(driver) || !scope.includes(auth.path))
    deny("authorization");
  if (c.signal?.aborted) deny("cancelled");
  return driver;
}

// O leitor é do host. A resposta do filho não fornece nem o recibo esperado
// nem a permissão de consultar outra execução.
function delivery(auth: TaskAuthorization) {
  try {
    if (auth.effects() !== "settled") deny("effect");
  } catch {
    deny("effect");
  }
  const raw = auth.readRun();
  if (!raw || raw.run_id !== auth.runId) deny("delivery");
  // A visão de status usa {} como fallback. Para revisar, só argumentos legíveis
  // na linha original podem sustentar o vínculo com o recibo.
  let args: unknown;
  try {
    args = readDecision(raw.args_json);
  } catch {
    deny("delivery");
  }
  if (!isRecord(args)) deny("delivery");
  const view = durableFromRow(raw);
  const receipt = view.child_receipts?.[0];
  if (
    view.status !== "complete" ||
    view.delivery_status !== "validated" ||
    view.tainted ||
    view.child_receipts?.length !== 1 ||
    view.child_recovery?.entries[0]?.phase !== "collected" ||
    !receipt ||
    receipt.checksum !== auth.checksum ||
    !receipt.required ||
    receipt.status !== "validated" ||
    receipt.node !== auth.node ||
    !receipt.physical ||
    !receipt.sha256 ||
    receipt.destination !== digest("destination", resolve(auth.path)) ||
    currentVersion(auth.path) !== receipt.physical
  )
    deny("delivery");
  const spec = validateSpec(view.spec);
  if (isValidationError(spec)) deny("delivery");
  const producer = spec.node(auth.node);
  const contracts = spec.meta.contracts;
  const children = isRecord(contracts) ? contracts.children : null;
  if (
    !producer ||
    producer.type !== "agent" ||
    receipt.objective !== digest("obligation", [spec.name, producer.fields]) ||
    !Array.isArray(children) ||
    children.length !== 1 ||
    !isRecord(children[0]) ||
    children[0].path !== auth.path
  )
    deny("delivery");
  return receipt.sha256;
}

export function admit(input: TaskAuthorization) {
  const driver = checked(input);
  const comparison = input.comparison;
  if (used.has(input) || used.has(comparison)) deny("used");
  used.add(input);
  used.add(comparison);
  // O retrato privado detecta alterações no pedido além das que a M06 já verifica.
  const auth: TaskAuthorization = {
    ...input,
    comparison: {
      ...comparison,
      scope: [...comparison.scope],
      control: { ...comparison.control },
      ...(comparison.limits ? { limits: { ...comparison.limits } } : {}),
    },
  };
  function verify() {
    const sha256 = delivery(auth);
    checked(input);
    if (sha256 !== initial) deny("stale");
    if (
      input.comparison !== comparison ||
      comparison.signal !== auth.comparison.signal ||
      !isDeepStrictEqual(auth, input)
    )
      deny("stale");
    return sha256;
  }
  const initial = delivery(auth);
  return { auth, driver, sha256: initial, verify };
}
