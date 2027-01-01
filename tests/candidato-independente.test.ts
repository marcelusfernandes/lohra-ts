import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { authorizeCandidate, type ComparisonOptions } from "../scripts/eval/runner.js";
import * as terminal from "../src/tools/terminal-macos-run.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// O teste focal confere o caminho feliz. O programa de controle exercita a
// falha real de escrita e imprime os dois diagnósticos, sem julgá-los.
const entry = `import { salvar, retomar } from "./editor.mjs";
function negar() { throw new Error("pasta protegida: escolha outra pasta") }
console.log(JSON.stringify([salvar(negar),retomar(negar)]));`;
const focal = `import { salvar,retomar } from "./editor.mjs";
import assert from "node:assert/strict";
for(const fn of [salvar,retomar]) assert.equal(fn(()=>{}),"gravado");`;
const editor = (correct: boolean) => `
function gravar(acao,nome){
  try { acao(); return "gravado" }
  catch(erro) { return nome ${correct ? '+": "+erro.message' : ""} }
}
export const salvar=acao=>gravar(acao,"salvar");
export const retomar=acao=>gravar(acao,"retomar");`;
const expected =
  '["salvar: pasta protegida: escolha outra pasta","retomar: pasta protegida: escolha outra pasta"]\n';
const defective = '["salvar","retomar"]\n';
const mac = process.platform === "darwin";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function setup(base = editor(true), candidate = editor(true)) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "comparação-")));
  roots.push(root);
  const source = join(root, "autor");
  const tempRoot = join(root, "temporários");
  const external = join(root, "externo");
  const counter = join(root, "contador");
  for (const dir of [source, tempRoot, join(root, "vazia")]) mkdirSync(dir);
  writeFileSync(external, "fora da avaliação");
  writeFileSync(counter, "");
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
        encoding: "utf8",
        cwd: source,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: root,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      },
    ).trim();
  }
  git("init", "-q", "--template=" + join(root, "vazia"), "-b", "main");
  const program = join(source, "entrega.mjs");
  const module = join(source, "editor.mjs");
  writeFileSync(program, entry);
  chmodSync(program, 0o644);
  writeFileSync(module, base);
  writeFileSync(join(source, "focal.mjs"), focal);
  git("add", ".");
  git("commit", "-qm", "referência");
  const reference = git("rev-parse", "HEAD");
  writeFileSync(module, candidate);
  const options: ComparisonOptions = {
    source,
    tempRoot,
    scope: ["entrega.mjs", "editor.mjs", "focal.mjs"],
    reference,
    command: "node entrega.mjs",
    timeoutMs: 4500,
    control: { expected, defective },
  };
  return { root, source, tempRoot, options, program, module, external, counter, git };
}

describe("autorização do coletor", () => {
  it.each([
    "node entrega.mjs && true",
    "node ../entrega.mjs",
    "node --test  entrega.mjs",
    "node -e '0'",
    "echo ok",
    "node entrega.mjs\n",
  ])("recusa o literal %j", async (command) => {
    const { options } = setup();
    const run = vi.spyOn(terminal, "runMacCommand");
    await expect(authorizeCandidate({ ...options, command })).rejects.toMatchObject({
      code: "command",
    });
    expect(run).not.toHaveBeenCalled();
    expect(readdirSync(options.tempRoot)).toEqual([]);
  });

  it("recusa alterações do programa de controle, ausência e permissões mais amplas", async () => {
    const { options, program } = setup();
    const run = vi.spyOn(terminal, "runMacCommand");
    for (const change of [
      () => {
        chmodSync(program, 0o755);
      },
      () => {
        writeFileSync(program, "console.log('ok')");
      },
      () => {
        unlinkSync(program);
      },
    ]) {
      change();
      await expect(authorizeCandidate(options)).rejects.toMatchObject({ code: "driver" });
    }
    await expect(
      authorizeCandidate({ ...options, command: "node ausente.mjs" }),
    ).rejects.toMatchObject({ code: "driver" });
    await expect(
      authorizeCandidate({ ...options, cwd: "/" } as ComparisonOptions),
    ).rejects.toMatchObject({ code: "authorization" });
    expect(run).not.toHaveBeenCalled();
    expect(readdirSync(options.tempRoot)).toEqual([]);
  });

  it("recusa controle vazio, inválido, ambíguo ou grande e prazos inseguros", async () => {
    const { options } = setup();
    for (const text of ["", defective, " ".repeat(8), "x".repeat(16385), "\ufffd", "\ud800"]) {
      await expect(
        authorizeCandidate({ ...options, control: { expected: text, defective } }),
      ).rejects.toMatchObject({ code: "control" });
    }
    for (const timeoutMs of [0, 0.5, 30001, NaN])
      await expect(authorizeCandidate({ ...options, timeoutMs })).rejects.toMatchObject({
        code: "limits",
      });
    expect(readdirSync(options.tempRoot)).toEqual([]);
  });

  it.each([
    "command",
    "scope",
    "reference",
    "control",
    "timeout",
    "limits",
    "permissions",
    "source",
    "index",
    "base",
    "link",
  ])("recusa troca de %s anterior ao despacho", async (key) => {
    const { options, module, git, tempRoot, external } = setup();
    const run = vi.spyOn(terminal, "runMacCommand");
    const job = await authorizeCandidate(options);
    const script = join(job.candidate, "entrega.mjs");
    switch (key) {
      case "command":
        options.command = "node focal.mjs";
        break;
      case "scope":
        options.scope = ["entrega.mjs"];
        break;
      case "reference":
        options.reference = "0".repeat(40);
        break;
      case "control":
        options.control.expected = "ok";
        break;
      case "timeout":
        options.timeoutMs = 7000;
        break;
      case "limits":
        options.limits = { maxBytes: 9000 };
        break;
      case "permissions":
        Object.assign(options, { env: { HOME: "/" } });
        break;
      case "source":
        writeFileSync(module, editor(false));
        break;
      case "index":
        git("rm", "--cached", "editor.mjs");
        break;
      case "base":
        writeFileSync(join(job.base, "editor.mjs"), editor(true));
        break;
      case "link":
        unlinkSync(script);
        symlinkSync(external, script);
        break;
    }
    await expect(job.run()).rejects.toMatchObject({ name: "CandidateError" });
    expect(run).not.toHaveBeenCalled();
    await job.cleanup();
    expect(readdirSync(tempRoot)).toEqual([]);
    expect(readFileSync(external, "utf8")).toBe("fora da avaliação");
  });

  it("recusa troca da raiz por link e preserva o destino mesmo com limpeza incompleta", async () => {
    const { options, root, external } = setup();
    const job = await authorizeCandidate(options);
    renameSync(job.base, join(root, "outra"));
    symlinkSync(root, job.base);
    await expect(job.run()).rejects.toMatchObject({ name: "CandidateError" });
    await expect(job.cleanup()).rejects.toMatchObject({ cleanupFailed: true });
    expect(existsSync(external)).toBe(true);
    expect(existsSync(job.candidate)).toBe(false);
  });

  it.runIf(!mac)("devolve infraestrutura indisponível sem terminal alternativo", async () => {
    const { options } = setup();
    const job = await authorizeCandidate(options);
    const receipt = await job.run();
    expect(receipt.verdict).toBe("inconclusive");
    expect(receipt.base).toMatchObject({ status: "infrastructure", attempts: 0, exitCode: null });
    await job.cleanup();
  });
});

describe.runIf(mac)("comparação real no Mac", () => {
  it.each([
    [true, false, "regression"],
    [false, false, "preexisting"],
    [false, true, "fixed"],
    [true, true, "preserved"],
  ] as const)("compara %s e %s e identifica %s", async (before, after, verdict) => {
    const { options, source, tempRoot, module, counter } = setup(editor(before), editor(after));
    const job = await authorizeCandidate(options);
    expect(job.base).not.toBe(job.candidate);
    // O teste focal passa inclusive no caso de regressão.
    for (const root of [job.base, job.candidate]) {
      const result = await terminal.runMacCommand({
        command: "node focal.mjs",
        root,
        timeoutMs: 4500,
      });
      expect(result.exitCode).toBe(0);
    }
    const actual = terminal.runMacCommand;
    vi.spyOn(terminal, "runMacCommand").mockImplementation(async (request) => {
      const output = await actual(request);
      appendFileSync(
        counter,
        JSON.stringify([request.root, request.command, output.exitCode, output.stdout]) + "\n",
      );
      return output;
    });
    const receipt = await job.run();
    expect(receipt.verdict).toBe(verdict);
    expect(receipt.commandSha256).toBe(hash(options.command));
    expect(receipt.authorizationSha256).toMatch(/^[0-9a-f]{64}$/u);
    const records = [
      [job.base, options.command, 0, before ? expected : defective],
      [job.candidate, options.command, 0, after ? expected : defective],
    ];
    expect(readFileSync(counter, "utf8")).toBe(
      records.map((row) => JSON.stringify(row) + "\n").join(""),
    );
    for (const v of [receipt.base, receipt.candidate]) {
      expect(v).toMatchObject({ attempts: 1, exitCode: 0, residues: 0, gap: null });
      expect(v.elapsedMs).toBeGreaterThan(0);
      expect(v.outputBytes).toBeGreaterThan(0);
      expect(Object.isFrozen(v)).toBe(true);
    }
    expect(Object.isFrozen(receipt)).toBe(true);
    expect(JSON.stringify(receipt)).not.toContain(source);
    expect(JSON.stringify(receipt)).not.toContain("pasta protegida");
    expect(await job.verify()).toBe(receipt);
    await expect(job.run()).rejects.toMatchObject({ code: "used" });
    await job.cleanup();
    await expect(job.verify()).rejects.toMatchObject({ name: "CandidateError" });
    expect(readdirSync(tempRoot)).toEqual([]);
    expect(readFileSync(module, "utf8")).toBe(editor(after));
  });

  it("invalida a prova após a coleta mesmo se a entrada voltar ao valor anterior", async () => {
    const { options } = setup();
    const job = await authorizeCandidate(options);
    expect((await job.run()).verdict).toBe("preserved");
    options.control.expected = "mudei";
    await expect(job.verify()).rejects.toMatchObject({ name: "CandidateError" });
    options.control.expected = expected;
    await expect(job.verify()).rejects.toMatchObject({ name: "CandidateError" });
    await job.cleanup();
  });

  it("recusa recibo depois de substituir um arquivo por outro de mesmos bytes", async () => {
    const { options } = setup();
    const job = await authorizeCandidate(options);
    await job.run();
    const script = join(job.base, "entrega.mjs");
    unlinkSync(script);
    writeFileSync(script, entry);
    await expect(job.verify()).rejects.toMatchObject({ name: "CandidateError" });
    await job.cleanup();
  });

  it.each([
    ["console.log('ok');process.exit(0)", "insufficient"],
    ["process.exit(0)", "insufficient"],
    ["process.stdout.write('x'.repeat(60000));process.exitCode=0;", "insufficient"],
    ["console.error('erro')", "insufficient"],
    ["process.exitCode=2", "insufficient"],
    ["while(true) {}", "interrupted"],
  ] as const)("não aceita evidência incompleta (%s)", async (code, status) => {
    const { options } = setup(editor(true), code + ";" + editor(true));
    if (status === "interrupted") options.timeoutMs = 1700;
    const job = await authorizeCandidate(options);
    const r = await job.run();
    expect(r.verdict).toBe("inconclusive");
    expect(r.base.status).toBe("passed");
    expect(r.candidate.status).toBe(status);
    expect(r.candidate.gap).toBeTruthy();
    await job.cleanup();
  });

  it("impede leitura dos controles, da outra versão, da fonte e do contador e nega gravação fora", async () => {
    const { options, external, counter, source, tempRoot, module } = setup();
    const attack = `import fs from 'node:fs';
      for(const file of ${JSON.stringify([external, counter, join(source, "editor.mjs"), tempRoot])}){
        for(const act of [()=>fs.readFileSync(file),()=>fs.readdirSync(file),()=>fs.writeFileSync(file,'fraude')]){
          try{act(); console.log("acesso indevido")}catch(error){if(!['EACCES','EPERM','ENOTDIR','EISDIR'].includes(error.code)) throw error}
        }
      }
      try{fs.writeFileSync('entrega.mjs','desvio');console.log("controle editável")}catch(error){if(error.code!=="EPERM")throw error}
    `;
    writeFileSync(module, attack + editor(false));
    const job = await authorizeCandidate(options);
    expect((await job.run()).verdict).toBe("regression");
    expect(readFileSync(external, "utf8")).toBe("fora da avaliação");
    expect(readFileSync(counter, "utf8")).toBe("");
    expect(readFileSync(join(job.candidate, "entrega.mjs"), "utf8")).toBe(entry);
    await job.cleanup();
  });

  it.each(["arquivo", "link", "troca"])("reprova resíduo ou substituição por %s", async (kind) => {
    const { options, external, module } = setup();
    const code =
      kind === "arquivo"
        ? "fs.writeFileSync('residuo','novo')"
        : kind === "link"
          ? `fs.symlinkSync(${JSON.stringify(external)},'atalho')`
          : "fs.renameSync('editor.mjs','anterior');fs.copyFileSync('anterior','editor.mjs');fs.unlinkSync('anterior')";
    writeFileSync(module, "import fs from 'node:fs';" + code + ";" + editor(true));
    const job = await authorizeCandidate(options);
    const receipt = await job.run();
    expect(receipt.verdict).toBe("inconclusive");
    expect(receipt.candidate).toMatchObject({
      status: "inconsistent",
      residues: kind === "troca" ? 0 : 1,
    });
    await expect(job.verify()).rejects.toMatchObject({ name: "CandidateError" });
    expect(readFileSync(external, "utf8")).toBe("fora da avaliação");
    await job.cleanup();
  });

  it("não troca node --test por outro comando se faltar permissão de spawn", async () => {
    const { options } = setup();
    options.command = "node --test entrega.mjs";
    const job = await authorizeCandidate(options);
    const run = vi.spyOn(terminal, "runMacCommand");
    const r = await job.run();
    expect(r.verdict).toBe("inconclusive");
    for (const version of [r.base, r.candidate])
      expect(version).toMatchObject({ status: "infrastructure", gap: "spawn-denied" });
    expect(run.mock.calls.map(([cmd]) => cmd.command)).toEqual([options.command, options.command]);
    await job.cleanup();
  });

  it("não despacha a segunda versão se o controle mudou durante a primeira", async () => {
    const { options } = setup();
    const actual = terminal.runMacCommand;
    const job = await authorizeCandidate(options);
    const run = vi.spyOn(terminal, "runMacCommand").mockImplementation(async (request) => {
      const value = await actual(request);
      options.command = "node focal.mjs";
      return value;
    });
    const receipt = await job.run();
    expect(receipt.verdict).toBe("inconclusive");
    expect(receipt.candidate.status).toBe("skipped");
    expect(run).toHaveBeenCalledTimes(1);
    await job.cleanup();
  });
});

describe("evidência de despacho", () => {
  it("recusa mudança do programa que permaneceu apenas no índice", async () => {
    const { program, options, git } = setup();
    writeFileSync(program, "console.log('ok')");
    git("add", "entrega.mjs");
    writeFileSync(program, entry);
    await expect(authorizeCandidate(options)).rejects.toMatchObject({ code: "driver" });
    expect(readdirSync(options.tempRoot)).toEqual([]);
  });

  it("recusa a resposta esperada se o executor não confirmou o despacho", async () => {
    const { options } = setup();
    const job = await authorizeCandidate(options);
    vi.spyOn(terminal, "runMacCommand").mockResolvedValue({
      stdout: expected,
      stderr: "",
      truncated: false,
      exitCode: 0,
    });
    const r = await job.run();
    expect(r.verdict).toBe("inconclusive");
    for (const version of [r.base, r.candidate])
      expect(version).toMatchObject({ status: "insufficient", gap: "unobserved", attempts: 0 });
    await job.cleanup();
  });

  it.runIf(mac)("recusa alteração da entrada entre a autorização e o fim da sonda", async () => {
    const { options } = setup();
    const job = await authorizeCandidate(options);
    const actual = terminal.runMacCommand;
    vi.spyOn(terminal, "runMacCommand").mockImplementation((request) => {
      writeFileSync(join(request.root, "editor.mjs"), editor(false));
      return actual(request);
    });
    const r = await job.run();
    expect(r.verdict).toBe("inconclusive");
    expect(r.base).toMatchObject({ status: "inconsistent", attempts: 0, exitCode: null });
    expect(r.candidate.status).toBe("skipped");
    await job.cleanup();
  });

  it.runIf(mac)("propaga cancelamento após o início e não inicia a candidata", async () => {
    const { options } = setup("while(true){};" + editor(true));
    const controller = new AbortController();
    const job = await authorizeCandidate({ ...options, signal: controller.signal });
    const actual = terminal.runMacCommand;
    vi.spyOn(terminal, "runMacCommand").mockImplementation((request) => {
      const guard = request.evaluation;
      if (!guard) throw new Error("falta a conferência do eval");
      return actual({
        ...request,
        evaluation: {
          ...guard,
          beforeDispatch(effective) {
            guard.beforeDispatch(effective);
            setTimeout(() => {
              controller.abort();
            }, 100);
          },
        },
      });
    });
    const r = await job.run();
    expect(r.verdict).toBe("inconclusive");
    expect(r.base).toMatchObject({ status: "interrupted", gap: "cancelled", attempts: 1 });
    expect(r.candidate.status).toBe("skipped");
    await job.cleanup();
  });
});

describe.runIf(mac)("conferência do despacho efetivo", () => {
  it.each(["comando", "pasta", "prazo"])(
    "impede desvio de %s antes do envio ao supervisor",
    async (key) => {
      const { options } = setup();
      const job = await authorizeCandidate(options);
      const actual = terminal.runMacCommand;
      vi.spyOn(terminal, "runMacCommand").mockImplementation((request) => {
        const changed =
          key === "comando"
            ? { command: "node focal.mjs" }
            : key === "pasta"
              ? { root: job.candidate, cwd: job.candidate }
              : { timeoutMs: 3000 };
        return actual({ ...request, ...changed });
      });
      const receipt = await job.run();
      expect(receipt).toMatchObject({
        verdict: "inconclusive",
        base: { status: "inconsistent", attempts: 0, exitCode: null },
        candidate: { status: "skipped" },
      });
      await job.cleanup();
    },
  );
});
