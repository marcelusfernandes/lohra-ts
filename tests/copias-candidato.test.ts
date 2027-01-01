import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { materialize, physicalRoot, tree } from "../scripts/eval/candidate-files.js";
import { budget, pin } from "../scripts/eval/candidate-policy.js";
import { prepareCandidate, type CandidateOptions } from "../scripts/eval/candidate.js";

const roots: string[] = [];
const file = (path: string) => readFileSync(path, "utf8");
const stat = (path: string) => lstatSync(path, { bigint: true });
const mode = (path: string) => Number(stat(path).mode & 0o777n);
const noCleanupFailure = { cleanupFailed: false };

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function emptyRepo() {
  const root = mkdtempSync(join(tmpdir(), "lohra-copias-"));
  roots.push(root);
  const source = join(root, "projeto local");
  const tempRoot = join(root, "temporários");
  const lib = join(source, "lib");
  const empty = join(root, "vazio");
  const external = join(root, "testemunha");
  writeFileSync(external, "fora");
  for (const path of [source, tempRoot, lib, empty]) mkdirSync(path);
  function git(...args: string[]) {
    return execFileSync(
      "/usr/bin/git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Teste",
        "-c",
        "user.email=teste@example.invalid",
        ...args,
      ],
      {
        cwd: source,
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          HOME: root,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      },
    ).trim();
  }
  git("init", "--quiet", "--template=" + empty, "-b", "main");
  return { root, source, tempRoot, lib, external, git };
}

function repo() {
  const { root, source, tempRoot, lib, external, git } = emptyRepo();
  const a = join(lib, "somar números.ts");
  const b = join(lib, "restaurado");
  const c = join(lib, "removido");
  const d = join(lib, "modo");
  writeFileSync(a, "// $Format:%H$");
  writeFileSync(b, "restaurado");
  writeFileSync(c, "removido");
  writeFileSync(d, "abc");
  chmodSync(d, 0o644);
  writeFileSync(join(source, ".env"), "NAO_COPIAR");
  writeFileSync(join(source, ".gitattributes"), "lib/*.ts export-subst\nlib/modo export-ignore\n");
  git("add", "-A");
  git("commit", "-qm", "referência");
  const reference = git("rev-parse", "HEAD");
  writeFileSync(a, "outro HEAD");
  git("commit", "-qam", "posterior");
  writeFileSync(a, "índice");
  writeFileSync(b, "somente índice");
  git("add", "lib");
  const staged = git("rev-parse", ":lib/restaurado");
  writeFileSync(a, "entrega");
  writeFileSync(b, "restaurado");
  unlinkSync(c);
  chmodSync(d, 0o755);
  writeFileSync(join(lib, "novo"), Buffer.from([0, 255, 1]));
  writeFileSync(join(source, ".gitattributes"), "lib/* filter=indesejado\n");
  const forbidden = "touch executou && cat";
  git("config", "filter.indesejado.clean", forbidden);
  git("config", "filter.indesejado.smudge", forbidden);
  const hooks = join(source, ".git", "hooks");
  mkdirSync(hooks);
  for (const name of ["post-index-change", "post-checkout", "fsmonitor-watchman"]) {
    writeFileSync(join(hooks, name), "#!/bin/sh\ntouch executou\nexit 1\n", { mode: 0o755 });
  }
  git("config", "core.fsmonitor", join(hooks, "fsmonitor-watchman"));
  const options: CandidateOptions = { source, tempRoot, reference, scope: ["lib"] };
  return { options, source, tempRoot, root, a, b, d, lib, staged, git, external };
}

describe("preparação independente", () => {
  it("congela o escopo, distingue base, índice e disco e preserva a fonte", async () => {
    const { options, a, source, tempRoot, staged, external } = repo();
    const before = stat(a);
    const index = join(source, ".git", "index");
    const initial = readFileSync(index);
    const scope = ["lib"];
    const preparation = prepareCandidate({ ...options, scope });
    scope[0] = ".env";
    const p = await preparation;
    expect(p.base).not.toEqual(p.candidate);
    expect(file(join(p.base, "lib/somar números.ts"))).toBe("// $Format:%H$");
    expect(file(join(p.base, "lib/removido"))).toBe("removido");
    expect(mode(join(p.base, "lib/modo"))).toBe(0o644);
    expect(mode(join(p.candidate, "lib/modo"))).toBe(0o755);
    expect(existsSync(join(p.candidate, "lib/removido"))).toBe(false);
    expect(readFileSync(join(p.candidate, "lib/novo"))).toEqual(Buffer.from([0, 255, 1]));
    expect(file(join(p.candidate, "lib/somar números.ts"))).toBe("entrega");
    expect(file(join(p.candidate, "lib/restaurado"))).toBe("restaurado");
    expect(p.index).toContainEqual({ path: "lib/restaurado", mode: "100644", oid: staged });
    for (const path of [p.base, p.candidate]) {
      expect(readdirSync(path)).toEqual(["lib"]);
      expect(stat(join(path, "lib/restaurado")).nlink).toBe(1n);
    }
    expect(JSON.stringify(p.receipt)).not.toMatch(
      /lib|entrega|NAO_COPIAR|temporários|projeto local/,
    );
    expect(p.receipt.reference).toBe(options.reference);
    expect(p.receipt.baseSha256).not.toBe(p.receipt.candidateSha256);
    await p.verify();
    writeFileSync(join(p.candidate, "lib/restaurado"), "modificado");
    await expect(p.verify()).rejects.toMatchObject(noCleanupFailure);
    expect(file(join(p.base, "lib/restaurado"))).toBe("restaurado");
    expect(file(join(source, "lib/restaurado"))).toBe("restaurado");
    expect(file(external)).toBe("fora");
    expect(stat(a).ctimeNs).toBe(before.ctimeNs);
    expect(readFileSync(index)).toEqual(initial);
    expect(existsSync(join(source, "executou"))).toBe(false);
    await p.cleanup();
    await p.cleanup();
    expect(readdirSync(tempRoot)).toEqual([]);
    await expect(p.verify()).rejects.toMatchObject(noCleanupFailure);
  });

  it("distingue alteração exclusiva do índice das duas cópias", async () => {
    const { options, git, staged } = repo();
    const first = await prepareCandidate(options);
    const oid = git("rev-parse", "HEAD:lib/modo");
    expect(oid).not.toBe(staged);
    git(
      "-c",
      "core.fsmonitor=false",
      "update-index",
      "--cacheinfo",
      "100644," + oid + ",lib/restaurado",
    );
    await expect(first.verify()).rejects.toMatchObject(noCleanupFailure);
    const second = await prepareCandidate(options);
    expect(first.receipt.baseSha256).toBe(second.receipt.baseSha256);
    expect(first.receipt.candidateSha256).toBe(second.receipt.candidateSha256);
    expect(first.receipt.indexSha256).not.toBe(second.receipt.indexSha256);
    await first.cleanup();
    await second.verify();
    await second.cleanup();
  });

  it("aceita lista literal com criação e exclusão, sem importar vizinhos", async () => {
    const { options } = repo();
    const p = await prepareCandidate({ ...options, scope: ["lib/novo", "lib/removido"] });
    expect(readdirSync(join(p.base, "lib"))).toEqual(["removido"]);
    expect(readdirSync(join(p.candidate, "lib"))).toEqual(["novo"]);
    await p.cleanup();
  });

  it.each(["arquivo", "pasta", "físico", "fifo", "segredo", "git"])(
    "recusa %s na árvore",
    async (kind) => {
      const { options, lib, external, root, tempRoot } = repo();
      const path = join(lib, "outro");
      if (kind === "arquivo") symlinkSync(external, path);
      if (kind === "pasta") symlinkSync(root, path);
      if (kind === "físico") linkSync(external, path);
      if (kind === "fifo") execFileSync("mkfifo", [path]);
      if (kind === "segredo") writeFileSync(join(lib, ".env.local"), "NAO_COPIAR");
      if (kind === "git") mkdirSync(join(lib, ".git"));
      await expect(prepareCandidate(options)).rejects.toMatchObject(noCleanupFailure);
      expect(file(external)).toBe("fora");
      expect(readdirSync(tempRoot)).toEqual([]);
    },
  );

  it("recusa referência móvel, escopo ambíguo, raiz sobreposta e atalhos físicos", async () => {
    const { options, source, tempRoot, root } = repo();
    const alias = join(root, "alias");
    symlinkSync(source, alias);
    for (const patch of [
      { reference: "HEAD" },
      { scope: [".."] },
      { scope: [] },
      { scope: ["lib", "lib/modo"] },
      { scope: [".git"] },
      { scope: ["inexistente"] },
      { tempRoot: source },
      { source: alias },
      { tempRoot: alias },
    ]) {
      await expect(prepareCandidate({ ...options, ...patch })).rejects.toMatchObject(
        noCleanupFailure,
      );
    }
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it("impõe limites inclusive à base e preserva a área alheia no cancelamento", async () => {
    const { options, tempRoot } = repo();
    writeFileSync(join(tempRoot, "alheio"), "mantenha");
    for (const limits of [
      { maxFiles: 3 },
      { maxFileBytes: 10 },
      { maxBytes: 16 },
      { timeoutMs: 0 },
    ]) {
      await expect(prepareCandidate({ ...options, limits })).rejects.toMatchObject(
        noCleanupFailure,
      );
    }
    const ctl = new AbortController();
    const preparing = prepareCandidate({ ...options, signal: ctl.signal });
    ctl.abort();
    await expect(preparing).rejects.toMatchObject({ code: "cancelled", cleanupFailed: false });
    expect(readdirSync(tempRoot)).toEqual(["alheio"]);
  });

  it.each(["origem", "base", "modo", "inclusão"])("detecta mudança de %s", async (kind) => {
    const { options, a } = repo();
    const p = await prepareCandidate(options);
    if (kind === "origem" || kind === "base") {
      const path = kind === "origem" ? a : join(p.base, "lib/modo");
      const bytes = readFileSync(path);
      unlinkSync(path);
      writeFileSync(path, bytes);
    } else if (kind === "modo") chmodSync(join(p.candidate, "lib/modo"), 0o644);
    else writeFileSync(join(p.base, "resíduo"), "");
    await expect(p.verify()).rejects.toMatchObject(noCleanupFailure);
    await p.cleanup();
  });

  it("não apaga uma raiz que perdeu e separa o diagnóstico de limpeza", async () => {
    const { options, root } = repo();
    const p = await prepareCandidate(options);
    renameSync(p.base, join(root, "deslocada"));
    mkdirSync(p.base);
    writeFileSync(join(p.base, "alheio"), "preserve");
    await expect(p.verify()).rejects.toMatchObject(noCleanupFailure);
    await expect(p.cleanup()).rejects.toMatchObject({ cleanupFailed: true, code: "cleanup" });
    await expect(p.cleanup()).rejects.toMatchObject({ cleanupFailed: true, code: "cleanup" });
    expect(file(join(p.base, "alheio"))).toBe("preserve");
    expect(existsSync(p.candidate)).toBe(false);
  });

  it("detecta substituição por bytes idênticos durante a cópia", () => {
    const root = mkdtempSync(join(tmpdir(), "lohra-troca-"));
    roots.push(root);
    const path = join(root, "um");
    const b = budget(
      pin({ source: root, tempRoot: root, scope: ["um", "dois"], reference: "a".repeat(40) }),
    );
    let changed = false;
    const clock = {
      ...b,
      remaining() {
        if (!changed && existsSync(path)) {
          changed = true;
          renameSync(path, path + ".old");
          writeFileSync(path, "conteúdo");
          chmodSync(path, 0o644);
          unlinkSync(path + ".old");
        }
        return b.remaining();
      },
    };
    const data = tree(
      ["um", "z"].map((name) => ({ path: name, mode: 0o644, bytes: Buffer.from("conteúdo") })),
    );
    expect(() => materialize(physicalRoot(root), data, clock)).toThrow("file-changed");
    expect(changed).toBe(true);
  });

  it("distingue ausência de prova, índice com link e prazo vencido", async () => {
    const { options, git, staged, tempRoot } = repo();
    await expect(prepareCandidate({ ...options, reference: "a".repeat(40) })).rejects.toMatchObject(
      { code: "git", cleanupFailed: false },
    );
    await expect(prepareCandidate({ ...options, limits: { timeoutMs: 1 } })).rejects.toMatchObject({
      code: "timeout",
      cleanupFailed: false,
    });
    git(
      "-c",
      "core.fsmonitor=false",
      "update-index",
      "--cacheinfo",
      "120000," + staged + ",lib/restaurado",
    );
    await expect(prepareCandidate(options)).rejects.toMatchObject({
      code: "index-entry",
      cleanupFailed: false,
    });
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it("recusa alteração na raiz de destino e preserva a causa da falha com limpeza incompleta", async () => {
    const { options, root, tempRoot } = repo();
    const preparing = prepareCandidate(options);
    renameSync(tempRoot, join(root, "anterior"));
    mkdirSync(tempRoot);
    writeFileSync(join(tempRoot, "de-terceiro"), "preserve");
    await expect(preparing).rejects.toMatchObject({ cleanupFailed: true });
    expect(file(join(tempRoot, "de-terceiro"))).toBe("preserve");
  });
});

describe("projeção do Git no escopo explícito", () => {
  it("distingue intenção de adicionar e arquivo vazio adicionado sem escrever o índice", async () => {
    const { source, tempRoot, git, lib } = emptyRepo();
    writeFileSync(join(source, "vazio"), "");
    git("add", "vazio");
    git("commit", "-qm", "base vazia");
    const options = { source, tempRoot, scope: ["lib"], reference: git("rev-parse", "HEAD") };
    writeFileSync(join(lib, "a"), "");
    git("add", "-N", "lib/a");
    const index = join(source, ".git/index");
    const before = readFileSync(index);
    const staged = () => git("ls-files", "-t", "--stage", "--sparse", "--", "lib");
    const text = staged();
    await expect(prepareCandidate(options)).rejects.toMatchObject({
      code: "index-intent",
      cleanupFailed: false,
    });
    expect(readFileSync(index)).toEqual(before);
    expect(readdirSync(tempRoot)).toEqual([]);
    git("add", "lib/a");
    expect(staged()).toEqual(text);
    const p = await prepareCandidate(options);
    expect(file(join(p.candidate, "lib/a"))).toBe("");
    await p.verify();
    git("rm", "-q", "--cached", "lib/a");
    git("add", "-N", "lib/a");
    expect(staged()).toEqual(text);
    await expect(p.verify()).rejects.toMatchObject({ code: "index-intent" });
    await p.cleanup();
  });

  it.each([
    ["tree", "link", "lib", "lib/a"],
    ["tree", "file", "lib/sub", "lib/sub/a"],
    ["index", "link", "lib/sub", "lib/sub/um/a"],
    ["index", "file", "lib", "lib/a"],
    ["index", "file", "LiB/sUb", "lib/sub/a"],
    ["tree", "link", "LIB", "lib/a"],
    ["index", "link", "lib/ÁrEA", "lib/área/novo"],
    ["tree", "file", "lib/ÁrEA", "lib/área/novo"],
  ])("recusa ancestral no %s como %s em %s para %s", async (where, kind, parent, path) => {
    const { source, tempRoot, git, external } = emptyRepo();
    writeFileSync(join(source, "outro"), "seguro");
    git("add", "outro");
    const target = join(source, parent);
    if (where === "index") git("commit", "-qm", "referência");
    rmSync(join(source, "lib"), { recursive: true });
    mkdirSync(join(target, ".."), { recursive: true });
    if (kind === "link") symlinkSync(external, target);
    else writeFileSync(target, "obstáculo");
    git("add", "--", parent);
    if (where === "tree") git("commit", "-qm", "referência");
    const reference = git("rev-parse", "HEAD");
    rmSync(join(source, parent.split("/")[0] ?? ""), { recursive: true });
    mkdirSync(join(source, path, ".."), { recursive: true });
    writeFileSync(join(source, path), "atual");
    if (where === "tree") {
      git("rm", "--cached", "--", parent);
      git("add", "--", path);
      git("commit", "-qm", "outro HEAD");
    }
    const index = join(source, ".git/index");
    const before = readFileSync(index);
    const preparing = prepareCandidate({ source, tempRoot, scope: [path], reference });
    // Em volume sensível a caixa os dois nomes podem ser distintos.
    if (lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) {
      await expect(preparing).rejects.toMatchObject({
        code: where + "-ancestor",
        cleanupFailed: false,
      });
    } else {
      const p = await preparing;
      expect(file(join(p.candidate, path))).toBe("atual");
      await p.cleanup();
    }
    expect(readFileSync(index)).toEqual(before);
    expect(readdirSync(tempRoot)).toEqual([]);
    expect(file(external)).toBe("fora");
  });

  it("aceita pasta realmente ausente, ignora irmãos e verifica ancestrais após preparar", async () => {
    const { source, tempRoot, git, lib, external } = emptyRepo();
    const parent = join(lib, "novo[1]*");
    mkdirSync(parent);
    symlinkSync(external, join(lib, "irmão"));
    writeFileSync(join(lib, ".env"), "privado");
    writeFileSync(join(parent, "vazio"), "");
    git("add", "lib");
    git("commit", "-qm", "referência");
    mkdirSync(join(parent, "pasta"));
    const added = "lib/novo[1]*/pasta/a";
    writeFileSync(join(source, added), "novo");
    const p = await prepareCandidate({
      source,
      tempRoot,
      reference: git("rev-parse", "HEAD"),
      scope: [added, "lib/novo[1]*/vazio"],
      limits: { maxFiles: 2 },
    });
    expect(file(join(p.base, "lib/novo[1]*/vazio"))).toBe("");
    expect(file(join(p.candidate, added))).toBe("novo");
    expect(readdirSync(join(p.base, "lib"))).toEqual(["novo[1]*"]);
    await p.verify();
    const oid = git("rev-parse", "HEAD:lib/novo[1]*/vazio");
    git("update-index", "--add", "--cacheinfo", "100644," + oid + ",lib/novo[1]*/pasta");
    await expect(p.verify()).rejects.toMatchObject({ code: "index-ancestor" });
    await p.cleanup();
  });
});

describe("identidade dos nomes no volume de trabalho", () => {
  const pairs = [
    ["ß", "ẞ"],
    ["ẞ", "ß"],
    ["\u0390", "\u03aa\u0301"],
    ["\u03aa\u0301", "\u0390"],
    ["ß", "SS"],
    ["SS", "ß"],
    ["é", "e"],
    ["ı", "i"],
    ["i", "ı"],
  ] as const;

  it.each(pairs)(
    "consulta o volume para %s e %s na referência e no índice",
    async (name, alias) => {
      const { source, tempRoot, git, external, lib } = emptyRepo();
      const referent = join(lib, "sub", name);
      const ancestor = "lib/sub/" + alias;
      const path = "lib/sub/" + name + "/x";
      mkdirSync(referent, { recursive: true });
      writeFileSync(join(source, path), "local");
      symlinkSync(external, join(source, "fora"));
      git("add", "fora");
      git("commit", "-qm", "sem ancestral");
      const options = { source, tempRoot, scope: [path], reference: git("rev-parse", "HEAD") };
      const before = stat(external);
      const target = lstatSync(join(source, ancestor), { bigint: true, throwIfNoEntry: false });
      const same = target?.ino === stat(referent).ino && target.dev === stat(referent).dev;
      const original = await prepareCandidate(options);
      const oid = git("rev-parse", "HEAD:fora");
      git("update-index", "--add", "--cacheinfo", "120000," + oid + "," + ancestor);
      const index = join(source, ".git/index");
      const check = async (where: string) => {
        const bytes = readFileSync(index);
        const preparing = prepareCandidate(options);
        if (same) {
          await expect(preparing).rejects.toMatchObject({
            code: where + "-ancestor",
            cleanupFailed: false,
          });
        } else {
          const p = await preparing;
          expect(file(join(p.candidate, path))).toBe("local");
          expect(readdirSync(p.base)).toEqual([]);
          await p.verify();
          await p.cleanup();
        }
        expect(readFileSync(index)).toEqual(bytes);
      };
      try {
        if (same) await expect(original.verify()).rejects.toMatchObject({ code: "index-ancestor" });
        else await original.verify();
      } finally {
        await original.cleanup();
      }
      await check("index");
      git("commit", "-qm", "link na referência");
      options.reference = git("rev-parse", "HEAD");
      git("update-index", "--force-remove", "--", ancestor);
      git("commit", "-qm", "HEAD sem link");
      await check("tree");
      expect(file(join(source, path))).toBe("local");
      expect(stat(external).ctimeNs).toBe(before.ctimeNs);
      expect(file(external)).toBe("fora");
      expect(readdirSync(tempRoot)).toEqual([]);
    },
  );

  it("confere também um ancestral ausente do disco e um caminho com vários nomes equivalentes", async () => {
    const { source, tempRoot, git, lib } = emptyRepo();
    const nested = "lib/ß/\u0390";
    const ancestor = "lib/ẞ/\u03aa\u0301";
    mkdirSync(join(source, nested), { recursive: true });
    writeFileSync(join(source, nested, "entrega"), "conteúdo");
    const same =
      lstatSync(join(source, ancestor), { bigint: true, throwIfNoEntry: false })?.ino ===
      stat(join(source, nested)).ino;
    git("add", "lib");
    git("commit", "-qm", "base");
    const reference = git("rev-parse", "HEAD");
    git("rm", "-rq", "lib");
    expect(existsSync(lib)).toBe(false);
    const blob = git("rev-parse", "HEAD:" + nested + "/entrega");
    git("update-index", "--add", "--cacheinfo", "100644," + blob + "," + ancestor);
    const preparing = prepareCandidate({
      source,
      tempRoot,
      scope: [nested + "/entrega"],
      reference,
    });
    if (same) await expect(preparing).rejects.toMatchObject({ code: "index-ancestor" });
    else {
      const p = await preparing;
      expect(file(join(p.base, nested, "entrega"))).toBe("conteúdo");
      await p.cleanup();
    }
    expect(existsSync(lib)).toBe(false);
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it("ignora nomes não relacionados sem transferi-los ou consumir a cota dos arquivos selecionados", async () => {
    const { source, tempRoot, git, lib } = emptyRepo();
    const name = "áéíóúàè";
    mkdirSync(join(lib, name));
    writeFileSync(join(lib, name, "x"), "x");
    for (let i = 0; i < 300; i++) writeFileSync(join(lib, "privado-" + String(i)), "fora");
    git("add", "lib");
    git("commit", "-qm", "base");
    const p = await prepareCandidate({
      source,
      tempRoot,
      reference: git("rev-parse", "HEAD"),
      scope: ["lib/" + name + "/x"],
      limits: { maxFiles: 1, maxBytes: 1 },
    });
    expect(readdirSync(join(p.base, "lib"))).toEqual([name]);
    expect(readdirSync(join(p.candidate, "lib"))).toEqual([name]);
    expect(JSON.stringify(p.receipt)).not.toContain("privado");
    expect(p.index).toHaveLength(1);
    await p.verify();
    await p.cleanup();
  });
  it("recusa nome inviável para a sonda e limpa todas as áreas", async () => {
    const { source, tempRoot, git } = emptyRepo();
    writeFileSync(join(source, "outro"), "original");
    git("add", "outro");
    git("commit", "-qm", "base");
    const reference = git("rev-parse", "HEAD");
    await expect(
      prepareCandidate({ source, tempRoot, scope: ["a".repeat(512)], reference }),
    ).rejects.toMatchObject({ code: "volume-probe", cleanupFailed: false });
    expect(readdirSync(tempRoot)).toEqual([]);
    expect(file(join(source, "outro"))).toBe("original");
  });

  it("recusa também uma folha com outra grafia para o mesmo destino", async () => {
    const { source, tempRoot, git, external, lib } = emptyRepo();
    const alias = join(lib, "ẞ");
    const target = join(lib, "ß");
    symlinkSync(external, alias);
    git("add", "lib");
    git("commit", "-qm", "base");
    const reference = git("rev-parse", "HEAD");
    unlinkSync(alias);
    writeFileSync(target, "local");
    git("update-index", "--force-remove", "--", "lib/ẞ");
    const same =
      lstatSync(alias, { bigint: true, throwIfNoEntry: false })?.ino === stat(target).ino;
    const preparing = prepareCandidate({ source, tempRoot, scope: ["lib/ß"], reference });
    if (same) await expect(preparing).rejects.toMatchObject({ code: "git-path" });
    else {
      const p = await preparing;
      expect(file(join(p.candidate, "lib/ß"))).toBe("local");
      await p.cleanup();
    }
    expect(file(external)).toBe("fora");
    expect(readdirSync(tempRoot)).toEqual([]);
  });
});
