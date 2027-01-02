import { createHash } from "node:crypto";
import { lstatSync, opendirSync, realpathSync } from "node:fs";
import { release } from "node:os";
import { dirname, join } from "node:path";
import { SANDBOX } from "../tools/terminal-macos-command.js";
import { budget, fingerprint, pin, refuse } from "./candidate-policy.js";
import { inventory, physicalRoot } from "./candidate-files.js";
import type { PreparedCandidate } from "./candidate.js";
import type { ComparisonOptions } from "./candidate-comparison.js";

const fields = new Set([
  "source",
  "tempRoot",
  "scope",
  "reference",
  "limits",
  "signal",
  "command",
  "control",
  "timeoutMs",
]);
const literal = /^node (?:--test )?([a-zA-Z0-9_][a-zA-Z0-9_.-]*\.mjs)$/u;

function control(text: string) {
  if (
    typeof text !== "string" ||
    text.length > 16384 ||
    !text.trim() ||
    Buffer.byteLength(text) > 16384 ||
    text.includes("\ufffd") ||
    Buffer.from(text).toString() !== text
  )
    refuse("control");
  return text;
}

export function authorize(options: ComparisonOptions) {
  if (Object.keys(options).some((key) => !fields.has(key))) refuse("authorization");
  const { source, tempRoot, command, timeoutMs } = options;
  const plan = pin(options);
  const driver = typeof command === "string" && command.length <= 256 && literal.exec(command)?.[1];
  if (!driver) refuse("command");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) refuse("limits");
  const rules: unknown = options.control;
  if (
    !rules ||
    typeof rules !== "object" ||
    Object.keys(rules).sort().join(",") !== "defective,expected"
  )
    refuse("control");
  const expected = control(options.control.expected);
  const defective = control(options.control.defective);
  if (expected === defective) refuse("control");
  const { scope, reference, limits } = plan;
  const settings = {
    source,
    tempRoot,
    reference,
    scope,
    limits,
    command,
    timeoutMs,
    expected,
    defective,
  };
  const commandSha256 = createHash("sha256").update(command).digest("hex");
  return { ...settings, driver, plan, commandSha256, key: fingerprint(settings) };
}
type Authorization = ReturnType<typeof authorize>;

function identity(path: string) {
  const s = lstatSync(path, { bigint: true });
  if (!s.isFile() || s.isSymbolicLink()) refuse("environment");
  return [path, s.dev, s.ino, s.size, s.mode, s.mtimeNs, s.ctimeNs].join(":");
}

function environment() {
  const node = realpathSync.native(process.execPath);
  if (process.platform === "darwin" && realpathSync.native(join(dirname(node), "node")) !== node)
    refuse("environment");
  const files =
    process.platform === "darwin" ? [node, SANDBOX, "/bin/sh", "/usr/bin/perl"] : [node];
  return fingerprint([
    "eval-mac-v1",
    process.platform,
    process.arch,
    release(),
    process.version,
    files.map((path) => identity(realpathSync.native(path))),
    "cwd=HOME=TMPDIR=root",
    "PATH=node:/usr/bin:/bin:/usr/sbin:/sbin",
    50000,
  ]);
}

function version(root: ReturnType<typeof physicalRoot>, plan: Authorization) {
  const { identity, content } = inventory(root, budget(plan.plan));
  const entry = content.files.find((file) => file.path === plan.driver);
  if (!entry) refuse("driver");
  const driver = fingerprint([entry.mode, createHash("sha256").update(entry.bytes).digest("hex")]);
  const mode = entry.mode === 0o755 ? "100755" : "100644";
  const blob = createHash("sha1")
    .update("blob " + String(entry.bytes.length) + "\0")
    .update(entry.bytes)
    .digest("hex");
  const directories = new Set(content.dirs);
  const known = new Set([...content.dirs, ...content.files.map((file) => file.path)]);
  // Contar cada raiz acrescentada uma vez. Nunca abrir uma inclusão, nem
  // seguir um link que tenha tomado o lugar de uma pasta conhecida.
  function residues() {
    const b = budget(plan.plan);
    let additions = 0;
    let visited = 0;
    function inspect(name: string) {
      b.remaining();
      const path = join(root.path, name);
      const row = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (!row?.isDirectory() || row.dev !== root.dev) return;
      const dir = opendirSync(path);
      try {
        for (let child = dir.readSync(); child; child = dir.readSync()) {
          b.remaining();
          if (++visited > 4096) refuse("entry-count");
          const raw = process.platform === "darwin" ? child.name.normalize("NFC") : child.name;
          const relative = name ? name + "/" + raw : raw;
          if (!known.has(relative)) additions++;
          else if (directories.has(relative)) inspect(relative);
        }
      } finally {
        dir.closeSync();
      }
    }
    root.verify();
    inspect("");
    root.verify();
    return additions;
  }
  return { identity, driver, mode, blob, residues, root };
}

// Depois de remover as cópias, ainda é possível conferir o vínculo físico da
// prova com a origem, o índice e o controle que produziram aquela comparação.
export function pinReviewSource(options: ComparisonOptions) {
  const auth = authorize(options);
  const source = physicalRoot(auth.source);
  const dot = join(source.path, ".git");
  const index = join(dot, "index");
  const initialIndex = identity(index);
  const host = environment();
  const initial = inventory(source, budget(auth.plan), true);
  return (receipt: PreparedCandidate["receipt"]) => {
    if (options.signal !== auth.plan.signal || authorize(options).key !== auth.key)
      refuse("authorization");
    if (host !== environment()) refuse("environment");
    source.verify();
    if (
      !lstatSync(dot).isDirectory() ||
      lstatSync(join(dot, "index.lock"), { throwIfNoEntry: false }) ||
      identity(index) !== initialIndex
    )
      refuse("index-changed");
    if (
      receipt.reference !== auth.reference ||
      receipt.scopeSha256 !== fingerprint(auth.scope) ||
      receipt.sourceSha256 !== initial.identity ||
      inventory(source, budget(auth.plan), true).identity !== initial.identity
    )
      refuse("source-changed");
  };
}

export function bind(options: ComparisonOptions, auth: Authorization, copies: PreparedCandidate) {
  const base = version(physicalRoot(copies.base), auth);
  const candidate = version(physicalRoot(copies.candidate), auth);
  const staged = copies.index.find((row) => row.path === auth.driver);
  if (base.driver !== candidate.driver || staged?.mode !== base.mode || staged.oid !== base.blob)
    refuse("driver");
  const source = physicalRoot(auth.source);
  const index = join(source.path, ".git", "index");
  const initialIndex = identity(index);
  const host = environment();
  const authorizationSha256 = fingerprint([
    auth.key,
    host,
    copies.receipt,
    initialIndex,
    base.root.path,
    base.identity,
    candidate.root.path,
    candidate.identity,
  ]);
  function current() {
    if (options.signal !== auth.plan.signal || authorize(options).key !== auth.key)
      refuse("authorization");
    if (auth.plan.signal?.aborted) refuse("cancelled");
    if (host !== environment()) refuse("environment");
    source.verify();
    if (!lstatSync(join(source.path, ".git")).isDirectory() || initialIndex !== identity(index))
      refuse("index-changed");
  }
  // O supervisor chama esta conferência síncrona depois das sondas. A
  // verificação completa, com Git, também ocorre antes e depois do comando.
  function beforeDispatch() {
    current();
    const b = budget(auth.plan);
    if (inventory(source, b, true).identity !== copies.receipt.sourceSha256)
      refuse("source-changed");
    for (const side of [base, candidate]) {
      if (inventory(side.root, b).identity !== side.identity) refuse("copy-changed");
    }
  }
  async function verify() {
    current();
    await copies.verify();
    current();
  }
  return { authorizationSha256, verify, beforeDispatch, base, candidate };
}
