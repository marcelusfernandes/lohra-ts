import {
  chmodSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ProcessShellLaunchError,
  resolveProcessShell,
  spawnProcessShell,
} from "./helpers/process-shell.js";

function removerTemporario(diretorio: string, remover = rmSync): void {
  // No Windows um executável recém-encerrado pode continuar ocupado.
  // Só o rmSync recursivo repete a remoção. O último erro chega ao Vitest.
  remover(diretorio, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}

describe("shell das bancadas de processo", () => {
  let root = "";
  let executableRoot = "";
  let executableCopy = "";
  beforeAll(() => {
    executableRoot = mkdtempSync(path.join(tmpdir(), "process-shell-executable-"));
    executableCopy = path.join(executableRoot, path.basename(process.execPath));
    copyFileSync(process.execPath, executableCopy);
    if (process.platform !== "win32") chmodSync(executableCopy, 0o755);
  });
  afterAll(() => {
    if (executableRoot) removerTemporario(executableRoot);
  });
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "process-shell-"));
  });
  afterEach(() => {
    removerTemporario(root);
  });

  it("limita as tentativas de remoção e propaga a falha final do sistema", () => {
    const ocupado = Object.assign(new Error("arquivo ocupado"), { code: "EBUSY" });
    const remover = vi.fn(() => {
      throw ocupado;
    });
    expect(() => {
      removerTemporario(root, remover);
    }).toThrow(ocupado);
    expect(remover).toHaveBeenCalledExactlyOnceWith(root, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 50,
    });
  });

  it("lança o shell real e preserva stdout, stderr e status", () => {
    const result = spawnProcessShell(["-c", "printf out; printf err >&2"], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("out");
    expect(result.stderr).toBe("err");
  });

  it("preserva stdin, cwd e ambiente sem mutar o objeto do chamador", () => {
    const cwd = path.join(root, "diretório com espaços");
    mkdirSync(cwd);
    writeFileSync(path.join(cwd, "marker"), "arquivo");
    const env = { ...process.env, TEST_MARKER: "ambiente" };
    const snapshot = { ...env };
    const result = spawnProcessShell(
      [
        "-c",
        'read line; printf "%s:%s:" "$line" "$TEST_MARKER"; cat marker; printf aviso >&2; exit 7',
      ],
      { cwd, input: "entrada\n", env, encoding: "utf8" },
    );
    expect(result.status).toBe(7);
    expect(result.stdout).toBe("entrada:ambiente:arquivo");
    expect(result.stderr).toBe("aviso");
    expect(env).toEqual(snapshot);
  });

  it("preserva JSON do stdin quando o shell executa um arquivo de script", () => {
    const probe = path.join(root, "transport-probe.sh");
    writeFileSync(
      probe,
      [
        "#!/bin/sh",
        "payload=$(cat)",
        'PE_PAYLOAD="$payload" node -e \'',
        'const raw = process.env.PE_PAYLOAD || "";',
        "let value; try { value = JSON.parse(raw); } catch { process.stderr.write(`payload-invalid length=${raw.length}`); process.exit(3); }",
        "process.stdout.write(JSON.stringify({tool: value.tool_name, file: value.tool_input?.file_path, cwd: value.cwd}));",
        "'",
        "",
      ].join("\n"),
    );
    const payload = {
      tool_name: "Write",
      tool_input: { file_path: path.join(root, "dummy.txt") },
      cwd: root,
    };
    const result = spawnProcessShell([probe], {
      input: JSON.stringify(payload),
      cwd: root,
      encoding: "utf8",
    });
    expect(result.status, JSON.stringify({ stdout: result.stdout, stderr: result.stderr })).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      tool: payload.tool_name,
      file: payload.tool_input.file_path,
      cwd: payload.cwd,
    });
  });

  it("identifica o shell a partir de um diretório com espaços, sem drive fixo", () => {
    const prefix = path.join(root, "git com espaços");
    const bin = path.join(prefix, "bin");
    mkdirSync(bin, { recursive: true });
    const shell = path.join(bin, process.platform === "win32" ? "sh.exe" : "sh");
    writeFileSync(shell, "fixture");
    if (process.platform === "win32") {
      const cmd = path.join(prefix, "cmd");
      mkdirSync(cmd);
      writeFileSync(path.join(cmd, "git.exe"), "fixture");
      expect(resolveProcessShell({ Path: path.join(root, "sem-shell"), PATH: cmd })).toBe(shell);
    } else {
      expect(resolveProcessShell({ PATH: bin })).toBe(shell);
    }
  });

  it("executa caminho absoluto com espaços sem camada extra de shell", () => {
    const bin = path.join(root, "bin com espaços");
    mkdirSync(bin);
    const nodeCopy = path.join(bin, path.basename(process.execPath));
    linkSync(executableCopy, nodeCopy);
    const result = spawnProcessShell(
      ["-e", "process.stdout.write('espaços')"],
      { encoding: "utf8" },
      nodeCopy,
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("espaços");
  });

  it("preserva a precedência do PATH do chamador diante do diretório do shell", () => {
    const preferredDir = path.join(root, "shim prioritário");
    const shellDir = path.join(root, "shell com concorrente");
    mkdirSync(preferredDir);
    mkdirSync(shellDir);
    const executable = process.platform === "win32" ? "gh.exe" : "gh";
    const preferred = path.join(preferredDir, executable);
    const competing = path.join(shellDir, executable);
    const shell = path.join(shellDir, path.basename(process.execPath));
    linkSync(executableCopy, shell);
    if (process.platform === "win32") {
      linkSync(executableCopy, preferred);
      linkSync(executableCopy, competing);
    } else {
      writeFileSync(preferred, "#!/bin/sh\nprintf preferred\n", { mode: 0o755 });
      writeFileSync(competing, "#!/bin/sh\nprintf competing\n", { mode: 0o755 });
    }

    const env = {
      ...process.env,
      PATH: `${preferredDir}${path.delimiter}${process.env.PATH ?? ""}`,
    };
    const result = spawnProcessShell(
      [
        "-e",
        "const {spawnSync}=require('node:child_process');const r=spawnSync('gh',['-e','process.stdout.write(process.execPath)'],{encoding:'utf8'});process.stdout.write(JSON.stringify({status:r.status,stdout:r.stdout,error:r.error?.code}))",
      ],
      { encoding: "utf8", env },
      shell,
    );
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      status: 0,
      stdout: process.platform === "win32" ? preferred : "preferred",
    });
  });

  it("shell ausente preserva ENOENT como causa explícita", () => {
    const emptyPath = path.join(root, "vazio");
    mkdirSync(emptyPath);
    expect(() => resolveProcessShell({ PATH: emptyPath })).toThrow(ProcessShellLaunchError);
    const missing = path.join(root, "ausente", "sh");
    expect(() => spawnProcessShell(["-c", "printf x"], { encoding: "utf8" }, missing)).toThrow(
      ProcessShellLaunchError,
    );
    try {
      spawnProcessShell(["-c", "printf x"], { encoding: "utf8" }, missing);
    } catch (error) {
      expect(error).toMatchObject({ status: null, cause: { code: "ENOENT" } });
    }
  });

  it("falha de inspeção do shell preserva a causa em vez de virar ausência", () => {
    const invalidPath = path.join(root, "invalid\0path");
    try {
      resolveProcessShell({ PATH: invalidPath });
      throw new Error("a inspeção deveria falhar");
    } catch (error) {
      expect(error).toBeInstanceOf(ProcessShellLaunchError);
      expect(error).toMatchObject({ cause: { code: "ERR_INVALID_ARG_VALUE" } });
    }
  });
});
