import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { homedir, platform, tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import type { Readable } from "node:stream";

export interface MacCommand {
  /** Diretório absoluto definido por quem autorizou a tarefa. */
  readonly root: string;
  /** Ausente ou relativo toma a raiz, não o cwd do Lohra, como base. */
  readonly cwd?: string;
  readonly command: string;
}

export const SANDBOX = "/usr/bin/sandbox-exec";
// O perfil é constante. O caminho entra como parâmetro, nunca como programa.
// A negação por padrão inclui rede e acesso a serviços Mach.
const PROFILE = `(version 1)
(deny default)
(allow process-fork process-exec file-read* sysctl-read)
(allow file-write* (subpath (param "ROOT")))`;

// Só o eval usa este perfil. A tarefa lê o próprio projeto, o executável
// fixado e recursos de sistema. O programa de controle é somente leitura.
const EVALUATION_PROFILE = `(version 1)
(deny default)
(allow process-fork process-exec sysctl-read)
(allow file-read-metadata (vnode-type DIRECTORY))
(allow file-read*
  (literal "/") (literal "/private/var/select/sh")
  (subpath (param "ROOT")) (literal (param "NODE"))
  (subpath "/System/Library") (subpath "/usr/lib") (subpath "/usr/share")
  (subpath "/bin") (subpath "/usr/bin")
  (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))
(allow file-write* (subpath (param "ROOT")))
(deny file-write* (literal (param "DRIVER")))`;

// O deny de setsid e setpgid não cobre os atributos de posix_spawn no Mac.
const GROUP_RESTRICTIONS =
  "\n(deny syscall-unix (syscall-number SYS_setsid SYS_setpgid SYS_posix_spawn))";

// Sonda fixa, sem comando do usuário e sem criar arquivos. Exigimos a
// negativa do kernel, não só o status zero do utilitário obsoleto.
export const PROBE = `
const fs = require("node:fs");
const assert = require("node:assert/strict");
assert.equal(process.cwd(), process.argv[1]);
fs.accessSync(process.env.HOME, fs.constants.W_OK);
assert.throws(() => fs.accessSync("/dev/null", fs.constants.W_OK), {code:"EPERM"});
const server = require("node:net").createServer();
server.once("error", error => {
  assert.equal(error.code, "EPERM");
  console.log("supported");
});
server.listen(0, "127.0.0.1", () => {
  server.close();
  throw new Error("loopback bind allowed");
});`;

function checkText(name: string, value: string): void {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.includes("\0") ||
    Buffer.from(value).toString() !== value
  ) {
    throw new Error(`invalid macOS command ${name}`);
  }
}

function physicalDirectory(name: string, path: string): string {
  try {
    // realpath nativo segue os links ANTES de "..", como o chdir do filho.
    const physical = realpathSync.native(path);
    if (!statSync(physical).isDirectory()) throw new Error("not a directory");
    return physical;
  } catch (cause) {
    throw new Error(`invalid macOS command ${name}: ${String(cause)}`, { cause });
  }
}

function contains(directory: string, path: string): boolean {
  return directory === path || path.startsWith(directory + "/");
}

function authorizedRoot(path: string): string {
  if (platform() !== "darwin") throw new Error("restricted command requires macOS");
  checkText("root", path);
  if (!isAbsolute(path)) throw new Error("macOS command root must be absolute");
  const root = physicalDirectory("root", path);
  // Só os aliases do próprio Mac. Um atalho mutável do projeto não pode
  // redirecionar a autorização para outra árvore entre chamadas.
  const expected = resolve(path).replace(/^\/(tmp|var)(?=\/|$)/, "/private/$1");
  if (root !== resolve(path) && root !== expected) throw new Error("redirected macOS command root");
  if (
    dirname(root) === "/" ||
    ["/Users", "/Volumes"].includes(dirname(root)) ||
    ["/private/var", "/private/tmp", "/private/var/tmp", "/private/var/folders"].includes(root) ||
    [homedir(), userInfo().homedir, tmpdir()].some((path) =>
      contains(root, physicalDirectory("root boundary", path)),
    ) ||
    contains(root, process.execPath)
  ) {
    throw new Error("macOS command root too broad");
  }
  return root;
}

// A sonda pode levar segundos. Não reutilize a permissão se o diretório
// passou a ser outro nesse intervalo, mesmo que o nome continue igual.
function rememberDirectory(path: string, phase = "during probe"): () => void {
  const { dev, ino } = statSync(path, { bigint: true });
  return () => {
    const current = statSync(path, { bigint: true });
    if (current.dev !== dev || current.ino !== ino || realpathSync.native(path) !== path) {
      throw new Error("macOS command directory changed " + phase);
    }
  };
}

/** Fixa a autorização da tarefa antes da primeira requisição ao modelo. */
export function macTaskRoot(path: string) {
  const root = authorizedRoot(path);
  return Object.freeze({ root, verify: rememberDirectory(root, "during task") });
}

function verifyPolicy(args: string[], cwd: string, env: NodeJS.ProcessEnv): void {
  const probe = spawnSync(SANDBOX, [...args, process.execPath, "-e", PROBE, cwd], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 2000,
    killSignal: "SIGKILL",
    maxBuffer: 4096,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (probe.error || probe.status !== 0 || probe.stdout !== "supported\n" || probe.stderr) {
    const cause =
      probe.error?.message ??
      (probe.stderr || probe.signal || `unexpected status or output (${String(probe.status)})`);
    throw new Error(`macOS sandbox probe failed: ${cause}`, { cause: probe.error });
  }
}

/** Validação comum, sem executar o programa do usuário. */
export function prepareMacCommand(
  options: MacCommand,
  mode: "supervised" | "standalone",
  driver?: string,
) {
  const root = authorizedRoot(options.root);
  const { command, cwd: requested = root } = options;
  checkText("command", command);
  checkText("cwd", requested);
  const cwd = physicalDirectory("cwd", isAbsolute(requested) ? requested : root + "/" + requested);
  if (!contains(root, cwd)) throw new Error("macOS command cwd outside root");

  const env = {
    PATH: dirname(process.execPath) + ":/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: root,
    TMPDIR: root,
    // Node copia esta variável do pai até com env explícito se a chave faltar.
    NODE_V8_COVERAGE: undefined,
  };
  const profile = mode === "supervised" ? PROFILE + GROUP_RESTRICTIONS : PROFILE;
  const args = ["-D", "ROOT=" + root];
  if (driver !== undefined) {
    if (
      mode !== "supervised" ||
      cwd !== root ||
      !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*\.mjs$/u.test(driver)
    )
      throw new Error("invalid macOS evaluation driver");
    args.push(
      "-D",
      "NODE=" + process.execPath,
      "-D",
      "DRIVER=" + root + "/" + driver,
      "-p",
      EVALUATION_PROFILE + GROUP_RESTRICTIONS,
    );
  } else args.push("-p", profile);
  const verifyRoot = rememberDirectory(root);
  const verifyCwd = rememberDirectory(cwd);
  return {
    args,
    cwd,
    env,
    command,
    verify: () => {
      verifyRoot();
      verifyCwd();
    },
  };
}

/** Uso interno, após autorização. Quem chama supervisiona a duração e os pipes. */
export function launchMacCommand(
  options: MacCommand,
): ChildProcessByStdio<null, Readable, Readable> {
  const { args, cwd, env, command, verify } = prepareMacCommand(options, "standalone");
  verifyPolicy(args, cwd, env);
  verify();
  return spawn(SANDBOX, [...args, "/bin/sh", "-c", "--", command], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
}
