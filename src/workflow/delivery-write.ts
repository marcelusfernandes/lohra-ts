import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, rmdirSync, type BigIntStats } from "node:fs";
import { basename, dirname, join } from "node:path";

import type { ChildToolDispatch } from "../orchestration/core.js";
import { checkedDestination, observeFileWrite } from "../tools/filesystem.js";
import { toolError } from "./sandbox.js";
import { contentHash } from "./cache.js";
import type { ChildResult, DeliveryRequest, DeliveryWrite } from "./runtime.js";

function version(file: BigIntStats): string {
  return contentHash(
    "file-v1",
    ...[file.dev, file.ino, file.birthtimeNs, file.ctimeNs, file.mtimeNs, file.size].map(String),
  );
}

export function currentVersion(path: string): string | null {
  const file = checkedDestination(process.cwd(), path).previous;
  return file ? version(file) : null;
}

type Allowed = (path: string) => boolean;
type Branch = { root: string; stat: BigIntStats; tails: string[][] };

function identity(stat: BigIntStats): string {
  return String(stat.dev) + "/" + String(stat.ino);
}

// Só remova entradas vazias que nós mesmos criamos. Tente toda a limpeza,
// inclusive se uma entrada foi trocada ou a remoção de outra falhou.
function removeMarkers(created: Map<string, string>): void {
  let failed = false;
  for (const [path, id] of [...created].reverse()) {
    try {
      if (identity(lstatSync(path, { bigint: true })) === id) rmdirSync(path);
      else failed = true;
    } catch {
      failed = true;
    }
  }
  if (failed) throw new Error("delivery probe cleanup failed");
}

// As equivalências de grafia do volume podem diferir das do JavaScript.
// Compare somente irmãos, em um único nível privado no mesmo diretório
// físico. Não crie o caminho declarado nem grave o conteúdo da entrega.
function probe(branch: Branch, names: Set<string>, allowed: Allowed): Map<string, string> | null {
  const folder = join(branch.root, "." + randomUUID() + ".noindex");
  if (
    !allowed(folder) ||
    identity(lstatSync(branch.root, { bigint: true })) !== identity(branch.stat)
  )
    return null;
  const created = new Map<string, string>();
  const ids = new Map<string, string>();
  const create = (path: string) => {
    mkdirSync(path, { mode: 0o700 });
    const stat = lstatSync(path, { bigint: true });
    created.set(path, identity(stat));
    if (!stat.isDirectory() || stat.dev !== branch.stat.dev || (stat.mode & 0o077n) !== 0n)
      throw new Error("delivery probe unavailable");
    return stat;
  };
  try {
    const privateRoot = identity(create(folder));
    const known = new Set<string>();
    for (const name of names) {
      const path = join(folder, name);
      if (!allowed(path) || identity(lstatSync(folder, { bigint: true })) !== privateRoot)
        return null;
      const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (entry && !known.has(identity(entry))) return null;
      const id = identity(entry ?? create(path));
      known.add(id);
      ids.set(name, id);
    }
    return ids;
  } finally {
    removeMarkers(created);
  }
}

// Ao chegar ao fim de um caminho com outro ainda no grupo, há colisão
// de arquivos ou um dos destinos teria de ser pasta para o outro.
function distinct(branch: Branch, depth: number, allowed: Allowed): boolean {
  if (branch.tails.length < 2) return true;
  const siblings = new Map<string, string[][]>();
  for (const tail of branch.tails) {
    const name = tail[depth];
    if (!name) return false;
    const group = siblings.get(name) ?? [];
    group.push(tail);
    siblings.set(name, group);
  }
  const names = new Set(siblings.keys());
  const inspect = names.size > 1 && [...names].some((s) => /\P{ASCII}/u.test(s));
  const ids = inspect ? probe(branch, names, allowed) : null;
  if (inspect && !ids) return false;
  const groups = new Map<string, string[][]>();
  for (const [name, tails] of siblings) {
    const key = ids?.get(name) ?? name.toUpperCase();
    groups.set(key, [...(groups.get(key) ?? []), ...tails]);
  }
  return [...groups.values()].every((tails) => distinct({ ...branch, tails }, depth + 1, allowed));
}

export function distinctDestinations(paths: readonly string[], allowed: Allowed): boolean {
  const deadline = performance.now() + 2000;
  const branches = new Map<string, Branch>();
  for (const path of paths) {
    // Recusa links, arquivos especiais e componentes inválidos antes de
    // qualquer sonda. Um arquivo existente já tem identidade consultável.
    let stat = checkedDestination(process.cwd(), path).previous;
    let root = path;
    const tail: string[] = [];
    while (!stat) {
      const parent = dirname(root);
      if (parent === root) return false;
      tail.push(basename(root));
      root = parent;
      stat = lstatSync(root, { bigint: true, throwIfNoEntry: false });
    }
    if (tail.length && !stat.isDirectory()) return false;
    const key = identity(stat);
    const branch: Branch = branches.get(key) ?? { root, stat, tails: [] };
    branch.tails.push(tail.reverse());
    branches.set(key, branch);
  }
  const permit = (path: string) => performance.now() <= deadline && allowed(path);
  return (
    [...branches.values()].every((b) => distinct(b, 0, permit)) && performance.now() <= deadline
  );
}

// Uma nova execução do runner (inclusive após correção de schema) recebe
// outro dispatcher. Uma resposta tardia conserva o turno em que começou.
export class DeliveryAttempt {
  private turn = 0;
  private sequence = 0;
  private written: DeliveryWrite | undefined;

  constructor(private readonly request: DeliveryRequest) {}

  wrap(dispatch: ChildToolDispatch, subId: string): ChildToolDispatch {
    const turn = ++this.turn;
    this.written = undefined;
    this.request.assigned?.(subId, turn);
    return async (name, args) => {
      if (this.request.authorized?.(subId, turn) === false)
        return toolError("child delivery no longer authorized");
      const { path, nonce } = this.request;
      if (name !== "write_file" || args.path !== path || typeof args.content !== "string")
        return dispatch(name, args);
      const content = args.content;
      let physical: string | undefined;
      let sequence = 0;
      const release = observeFileWrite(args, (stat) => {
        if (turn !== this.turn) return;
        sequence = ++this.sequence;
        this.written = undefined;
        physical = version(stat);
      });
      try {
        const result = await dispatch(name, args);
        if (physical && turn === this.turn && sequence === this.sequence) {
          const envelope = JSON.parse(result) as Record<string, unknown>;
          if (
            envelope.ok === true &&
            envelope.path === path &&
            envelope.bytes_written === Buffer.byteLength(content)
          )
            this.written = Object.freeze({
              subId,
              turn,
              nonce,
              physical,
              sha256: createHash("sha256").update(content).digest("hex"),
            });
        }
        return result;
      } finally {
        release();
      }
    };
  }

  confirm(subId: string, result: ChildResult): void {
    this.request.confirm?.(subId, this.turn, result);
  }

  get write(): DeliveryWrite | undefined {
    return this.written;
  }
}
