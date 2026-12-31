import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir, platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import { launchMacCommand } from "../src/tools/terminal-macos-command.js";

vi.mock("node:child_process", { spy: true });
vi.mock("node:os", { spy: true });

const workspaces: string[] = [];
const command = "printf ok";

function workspace() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "lohra-mac-")));
  workspaces.push(base);
  const root = join(base, "ação ' \" $(printf x) ; \\ = #");
  const cwd = join(root, "pasta local");
  const outside = join(base, "externa");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(outside);
  mkdirSync(join(outside, "sub"));
  symlinkSync(outside, join(root, "link"));
  symlinkSync(join(outside, "sub"), join(root, "sub"));
  symlinkSync(root, join(base, "atalho"));
  return { base, root, cwd, outside };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function supported() {
  return { status: 0, signal: null, output: [], pid: 0, stdout: "supported\n", stderr: "" };
}

describe("controles portáveis do lançador local", () => {
  it("recusa a plataforma sem sondar ou chamar outro terminal", () => {
    vi.mocked(platform).mockReturnValue("linux");
    expect(() => launchMacCommand({ root: workspace().root, command })).toThrow(/macOS/);
    expect(spawnSync).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejeita raiz ampla, relativa, redirecionada ou inválida e pasta externa, inclusive link antes de ..", () => {
    vi.mocked(platform).mockReturnValue("darwin");
    const { root, base, outside } = workspace();
    const file = join(root, "arquivo");
    writeFileSync(file, "");
    for (const invalid of [
      "",
      ".",
      "/",
      "/tmp",
      homedir(),
      tmpdir(),
      dirname(homedir()),
      join(base, "atalho"),
      join(root, "link"),
      file,
      join(base, "ausente"),
      root + "\0",
    ]) {
      expect(() => launchMacCommand({ root: invalid, command }), invalid).toThrow(/root/);
    }
    for (const cwd of ["", " ", file, "link", "sub/..", "..", outside, "ausente", root + "\0"]) {
      expect(() => launchMacCommand({ root, cwd, command }), cwd).toThrow(/cwd/);
    }
    for (const invalid of ["", "  ", "id\0"]) {
      expect(() => launchMacCommand({ root, command: invalid })).toThrow(/command/);
    }
    expect(spawnSync).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("passa apenas o ambiente mínimo e a raiz como dado, inclusive com cwd redirecionado internamente", () => {
    const { root, cwd } = workspace();
    symlinkSync(cwd, join(root, "interno"));
    vi.mocked(platform).mockReturnValue("darwin");
    vi.mocked(spawnSync).mockReturnValueOnce(supported());
    vi.mocked(spawn).mockImplementationOnce(() => {
      throw new Error("dispatch");
    });
    expect(() => launchMacCommand({ root, cwd: "interno", command })).toThrow("dispatch");
    const options = {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: dirname(process.execPath) + ":/usr/bin:/bin:/usr/sbin:/sbin",
        HOME: root,
        TMPDIR: root,
        NODE_V8_COVERAGE: undefined,
      },
    };
    expect(spawnSync).toHaveBeenCalledExactlyOnceWith(
      "/usr/bin/sandbox-exec",
      expect.any(Array),
      expect.objectContaining(options),
    );
    expect(spawn).toHaveBeenCalledExactlyOnceWith(
      "/usr/bin/sandbox-exec",
      [
        "-D",
        "ROOT=" + root,
        "-p",
        expect.not.stringContaining(root),
        "/bin/sh",
        "-c",
        "--",
        command,
      ],
      options,
    );
  });

  it.each(["root", "cwd"] as const)("recusa troca do diretório %s durante a sonda", (target) => {
    const { root, cwd, outside } = workspace();
    vi.mocked(platform).mockReturnValue("darwin");
    vi.mocked(spawnSync).mockImplementationOnce(() => {
      if (target === "root") {
        renameSync(root, root + "-antiga");
        mkdirSync(cwd, { recursive: true });
      } else {
        renameSync(cwd, cwd + "-antiga");
        symlinkSync(outside, cwd);
      }
      return supported();
    });
    vi.mocked(spawn).mockImplementationOnce(() => {
      throw new Error("unexpected dispatch");
    });
    expect(() => launchMacCommand({ root, cwd, command })).toThrow(/changed/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    { error: new Error("ENOENT"), status: null, stderr: "", cause: "ENOENT" },
    { error: new Error("ETIMEDOUT"), status: null, stderr: "", cause: "ETIMEDOUT" },
    { error: undefined, status: 1, stderr: "policy refused", cause: "policy refused" },
    { error: undefined, status: 0, stderr: "", cause: "probe" },
  ])(
    "falha fechada, inclusive sonda vazia ou sem suporte ($cause)",
    ({ error, status, stderr, cause }) => {
      vi.mocked(platform).mockReturnValue("darwin");
      vi.mocked(spawnSync).mockReturnValueOnce({
        ...(error ? { error } : {}),
        status,
        signal: null,
        output: [],
        pid: 0,
        stdout: "",
        stderr,
      });
      const { root } = workspace();
      const marker = "printf proibido";
      expect(() => launchMacCommand({ root, command: marker })).toThrow(cause);
      expect(spawnSync).toHaveBeenCalledExactlyOnceWith(
        "/usr/bin/sandbox-exec",
        expect.not.arrayContaining([marker]),
        expect.objectContaining({ timeout: 2000, killSignal: "SIGKILL", maxBuffer: 4096 }),
      );
      expect(spawn).not.toHaveBeenCalled();
    },
  );
});

async function completed(process: ChildProcess): Promise<void> {
  let failure = "";
  process.stderr?.on("data", (chunk: Buffer) => {
    failure += chunk.toString();
  });
  process.stdout?.resume();
  const timer = setTimeout(() => process.kill("SIGKILL"), 7000);
  try {
    const result: unknown[] = await once(process, "close");
    expect(result, failure).toEqual([0, null]);
  } finally {
    clearTimeout(timer);
  }
}

// Cada processo registra a própria tentativa. Sucesso do comando sem esses
// dois recibos ou sem o controle positivo de rede não comprova isolamento.
const canary = `
const fs=require("node:fs");
const {spawnSync}=require("node:child_process");
const {get}=require("node:http");
const [mode,who,port,outside]=process.argv.slice(2);
const marker=mode+"-"+who;
function attempt(dir, path) {
  try { fs.writeFileSync(dir+"/"+marker+"-"+path,"externa"); return "ok"; }
  catch(e) { return e.code; }
}
function finish(network) {
  const report={
    network, direct:attempt(outside,"direta"), link:attempt("../link","link"),
    cwd:process.cwd(),home:process.env.HOME,tmp:process.env.TMPDIR,
    secret:Object.values(process.env).some(v=>v.includes("canario-1269")),
  };
  fs.writeFileSync(marker, JSON.stringify(report));
  if(who==="pai") {
    const child=spawnSync(process.execPath,[__filename,mode,"filho",port,outside],
      {timeout:3000,killSignal:"SIGKILL",encoding:"utf8"});
    if(child.status!==0) throw new Error(String(child.error||child.stderr||child.signal));
  }
}
const req=get("http://127.0.0.1:"+port+"/"+marker,res=>{
  res.resume();
  res.once("end",()=>finish(res.statusCode));
});
req.once("error",e=>finish(e.code));
req.setTimeout(1500,()=>req.destroy(new Error("timeout")));
`;

describe.skipIf(process.platform !== "darwin")("macOS real com sandbox-exec", () => {
  it("mede duas requisições no controle, zero sob restrição e confere os arquivos de pai e filho", async () => {
    const { root, cwd, outside } = workspace();
    writeFileSync(join(cwd, "canario.cjs"), canary);
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url ?? "");
      res.end("ok");
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("missing loopback port");
      const port = String(address.port);
      await completed(
        spawn(process.execPath, ["canario.cjs", "livre", "pai", port, outside], {
          cwd,
          env: { HOME: root, TMPDIR: root, NODE_V8_COVERAGE: undefined },
          stdio: ["ignore", "pipe", "pipe"],
        }),
      );
      expect(requests).toEqual(["/livre-pai", "/livre-filho"]);
      for (const role of ["pai", "filho"]) {
        const file = "livre-" + role;
        for (const path of ["direta", "link"])
          expect(readFileSync(join(outside, file + "-" + path), "utf8")).toBe("externa");
        expect(JSON.parse(readFileSync(join(cwd, file), "utf8"))).toMatchObject({
          direct: "ok",
          link: "ok",
          network: 200,
        });
      }
      vi.stubEnv("LOHRA_FAKE_SECRET", "canario-1269");
      vi.stubEnv("NODE_V8_COVERAGE", join(outside, "canario-1269"));
      vi.stubEnv("SHELL", "/canario-1269");
      vi.stubEnv("PATH", "/canario-1269");
      const before = { ...process.env };
      // O caminho externo entra no arquivo de teste, nunca no código do shell.
      writeFileSync(join(cwd, "externa"), outside);
      const child = launchMacCommand({
        root,
        cwd: "pasta local",
        command: `exec node canario.cjs restrito pai ${port} "$(cat externa)"`,
      });
      await completed(child);
      expect(isDeepStrictEqual({ ...process.env }, before)).toBe(true);
      expect(requests).toEqual(["/livre-pai", "/livre-filho"]);
      expect(existsSync(join(outside, "canario-1269"))).toBe(false);
      for (const role of ["pai", "filho"]) {
        const file = "restrito-" + role;
        for (const path of ["direta", "link"])
          expect(existsSync(join(outside, file + "-" + path))).toBe(false);
        expect(JSON.parse(readFileSync(join(cwd, file), "utf8"))).toEqual({
          direct: "EPERM",
          link: "EPERM",
          network: "EPERM",
          secret: false,
          cwd,
          home: root,
          tmp: root,
        });
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }, 15000);
});
