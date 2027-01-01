import { ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runMacCommand } from "../src/tools/terminal-macos-run.js";

vi.mock("node:child_process", { spy: true });
vi.mock("node:os", { spy: true });

let root: string;
const command = "printf teste";
const timeoutMs = 3000;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "lohra-ciclo-")));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function simulate() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.mocked(platform).mockReturnValue("darwin");
  const now = vi.spyOn(process.hrtime, "bigint").mockReturnValue(0n);
  const query = vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("empty"), { code: "ESRCH" });
  });
  const send = vi.fn(() => true);
  const disconnect = vi.fn();
  const child = new ChildProcess();
  Object.defineProperties(child, {
    pid: { value: 444444 },
    connected: { value: true },
    send: { value: send },
    disconnect: { value: disconnect },
    stdout: { value: new PassThrough() },
    stderr: { value: new PassThrough() },
  });
  vi.mocked(spawn).mockReturnValueOnce(child);
  function exited() {
    child.emit("message", { kind: "exit", code: 0, signal: null });
    child.emit("exit", null, "SIGKILL");
    child.emit("close", null, "SIGKILL");
  }
  return { child, send, disconnect, now, query, exited };
}

function denied(): never {
  throw Object.assign(new Error("access denied"), { code: "EPERM" });
}

describe("controles do prazo, lançamento e término", () => {
  it("recusa plataforma, prazo inválido e cancelamento prévio antes do lançamento", async () => {
    vi.mocked(platform).mockReturnValue("linux");
    await expect(runMacCommand({ root, command, timeoutMs })).rejects.toThrow(/requires macOS/);
    vi.mocked(platform).mockReturnValue("darwin");
    for (const timeoutMs of [0, -1, 0.2, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
      await expect(runMacCommand({ root, command, timeoutMs })).rejects.toThrow(/timeout/);
    }
    await expect(
      runMacCommand({ root, command, timeoutMs, signal: AbortSignal.abort() }),
    ).rejects.toThrow(/cancel/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("registra falha do spawn sem sinal ou segundo lançamento", async () => {
    vi.mocked(platform).mockReturnValue("darwin");
    vi.mocked(spawn).mockImplementationOnce(() => {
      throw new Error("EAGAIN");
    });
    await expect(runMacCommand({ root, command, timeoutMs })).rejects.toThrow(/EAGAIN/);
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("sonda sob o perfil de grupo e falha fechada sem entregar o comando", async () => {
    const { child, send, exited } = simulate();
    const pending = runMacCommand({ root, command, timeoutMs });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        file: "/usr/bin/sandbox-exec",
        args: [
          "-D",
          "ROOT=" + root,
          "-p",
          expect.stringContaining(
            "(deny syscall-unix (syscall-number SYS_setsid SYS_setpgid SYS_posix_spawn))",
          ),
        ],
      }),
    );
    child.emit("message", { kind: "error", message: "macOS sandbox probe failed: setsid" });
    exited();
    await expect(pending).rejects.toThrow(/probe failed: setsid/);
    expect(JSON.stringify(send.mock.calls)).not.toContain(command);
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("revalida a pasta após a sonda assíncrona", async () => {
    const { child, send, exited } = simulate();
    mkdirSync(file("alvo"));
    const pending = runMacCommand({ root, cwd: "alvo", command, timeoutMs });
    renameSync(file("alvo"), file("anterior"));
    mkdirSync(file("alvo"));
    child.emit("message", "ready");
    exited();
    await expect(pending).rejects.toThrow(/changed during probe/);
    expect(JSON.stringify(send.mock.calls)).not.toContain(command);
  });

  it("distingue sinal do shell e perda do supervisor", async () => {
    const { child } = simulate();
    const pending = runMacCommand({ root, command, timeoutMs });
    child.emit("message", "ready");
    child.emit("message", { kind: "exit", code: null, signal: "SIGABRT" });
    child.emit("exit", null, "SIGTERM");
    child.emit("close", null, "SIGTERM");
    await expect(pending).rejects.toThrow(/signal SIGABRT.*cleanup failed/);
  });

  it("bloqueia despacho se o tempo avançou durante a sonda, mesmo antes do timer", async () => {
    const { child, now, send, exited } = simulate();
    const pending = runMacCommand({ root, command, timeoutMs });
    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      expect.any(Array),
      expect.objectContaining({ detached: true }),
    );
    expect(JSON.stringify(send.mock.calls)).not.toContain(command);
    now.mockReturnValue(3_000_000_000n);
    child.emit("message", "ready");
    expect(JSON.stringify(send.mock.calls)).not.toContain(command);
    exited();
    await expect(pending).rejects.toThrow(/^command timed out(?: after \d+ms)?$/);
    expect(() => {
      assertGone("pai");
    }).toThrow(/sem marcador de início: pai/);
  });

  it("revê o relógio contínuo também ao confirmar uma saída aparentemente bem-sucedida", async () => {
    const { child, now, send, exited } = simulate();
    const pending = runMacCommand({ root, command, timeoutMs });
    child.emit("message", "ready");
    expect(JSON.stringify(send.mock.calls)).toContain(command);
    now.mockReturnValue(3_000_000_001n);
    exited();
    await expect(pending).rejects.toThrow(/^command timed out(?: after \d+ms)?$/);
  });

  it("nega sucesso se o grupo não desaparece, sem sinalizar após coleta", async () => {
    const { child, query, now, exited } = simulate();
    query.mockReturnValue(true);
    const pending = runMacCommand({ root, command, timeoutMs });
    child.emit("message", "ready");
    exited();
    now.mockReturnValue(975_000_000n);
    vi.advanceTimersByTime(25);
    now.mockReturnValue(1_000_000_000n);
    vi.advanceTimersByTime(25);
    await expect(pending).rejects.toThrow(
      /cleanup failed: group termination not confirmed in 1000ms$/,
    );
    expect(query.mock.calls).toEqual([
      [-444444, 0],
      [-444444, 0],
    ]);
  });

  it("após EPERM aguarda ESRCH na próxima consulta antes de confirmar sucesso", async () => {
    const { child, query, exited } = simulate();
    query.mockImplementationOnce(denied);
    const pending = runMacCommand({ root, command, timeoutMs });
    child.emit("message", "ready");
    exited();
    vi.advanceTimersByTime(24);
    expect(query.mock.calls).toEqual([[-444444, 0]]);
    vi.advanceTimersByTime(1);
    await expect(pending).resolves.toMatchObject({ exitCode: 0 });
    expect(query.mock.calls).toEqual([
      [-444444, 0],
      [-444444, 0],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserva o timeout se a consulta passa de EPERM para ESRCH", async () => {
    const { child, query, now, exited } = simulate();
    query.mockImplementationOnce(denied);
    const pending = runMacCommand({ root, command, timeoutMs });
    child.emit("message", "ready");
    now.mockReturnValue(3_000_000_000n);
    exited();
    vi.advanceTimersByTime(25);
    await expect(pending).rejects.toThrow(/^command timed out after 3000ms$/);
    expect(query.mock.calls).toEqual([
      [-444444, 0],
      [-444444, 0],
    ]);
  });

  it("expõe EPERM persistente sem renovar a limpeza iniciada no cancelamento", async () => {
    const { child, query, now, exited } = simulate();
    query.mockImplementation(denied);
    const cancel = new AbortController();
    const pending = runMacCommand({ root, command, timeoutMs, signal: cancel.signal });
    child.emit("message", "ready");
    cancel.abort();
    now.mockReturnValue(950_000_000n);
    exited();
    now.mockReturnValue(975_000_000n);
    vi.advanceTimersByTime(25);
    now.mockReturnValue(1_000_000_000n);
    vi.advanceTimersByTime(25);
    await expect(pending).rejects.toThrow(
      /^command cancelled; macOS cleanup failed: .*1000ms.*EPERM/,
    );
    expect(query.mock.calls).toEqual([
      [-444444, 0],
      [-444444, 0],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reprova outro código imediatamente, mesmo com EPERM na mensagem", async () => {
    const { child, query, exited } = simulate();
    query.mockImplementation(() => {
      throw Object.assign(new Error("EPERM? Erro inesperado"), { code: "EINVAL" });
    });
    const pending = runMacCommand({ root, command, timeoutMs });
    child.emit("message", "ready");
    exited();
    await expect(pending).rejects.toThrow(/cleanup failed.*Erro inesperado/);
    expect(query.mock.calls).toEqual([[-444444, 0]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("após disconnect, confirma exit e os dois pipes mesmo sem close agregado do Node", async () => {
    const { child, now, query } = simulate();
    const cancel = new AbortController();
    const pending = runMacCommand({ root, command, timeoutMs, signal: cancel.signal });
    child.emit("message", "ready");
    cancel.abort();
    child.emit("disconnect");
    child.emit("exit", null, "SIGKILL");
    child.stderr?.emit("close");
    expect(query).not.toHaveBeenCalled();
    child.stdout?.emit("close");
    now.mockReturnValue(2_000_000_000n);
    vi.advanceTimersByTime(2000);
    await expect(pending).rejects.toThrow(/^command cancelled$/);
    expect(query).toHaveBeenCalledWith(-444444, 0);
  });

  it("limita a limpeza até se o supervisor parar de responder", async () => {
    const { child, now, disconnect } = simulate();
    const pending = runMacCommand({ root, command, timeoutMs });
    child.emit("message", "ready");
    now.mockReturnValue(3_010_000_000n);
    vi.advanceTimersByTime(timeoutMs);
    expect(disconnect).toHaveBeenCalled();
    now.mockReturnValue(5_010_000_000n);
    vi.advanceTimersByTime(2000);
    await expect(pending).rejects.toThrow(/timed out.*cleanup failed/);
    expect(vi.getTimerCount()).toBe(0);
  });
});

function file(name: string) {
  return join(root, name);
}

async function waitFor(name: string, timeout = 1500) {
  return await vi.waitFor(() => markerPid(name), { timeout, interval: 10 });
}

function markerPid(name: string) {
  expect(existsSync(file(name)), "sem marcador de início: " + name).toBe(true);
  const pid = Number(readFileSync(file(name), "utf8"));
  expect(Number.isSafeInteger(pid)).toBe(true);
  expect(pid).toBeGreaterThan(1);
  return pid;
}

function assertGone(name: string) {
  const pid = markerPid(name);
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
}

function elapsedMs(start: bigint) {
  return Number(process.hrtime.bigint() - start) / 1e6;
}

function assertDuration(start: bigint) {
  const duration = elapsedMs(start);
  expect(duration).toBeGreaterThanOrEqual(timeoutMs);
  // Um segundo de limpeza e até 300 ms de folga para o agendamento do teste.
  expect(duration).toBeLessThan(timeoutMs + 1300);
}

function groupStates(supervisor: number, shell: number) {
  const rows = execFileSync("/bin/ps", ["-p", [supervisor, shell].join(","), "-o", "pgid=,stat="], {
    encoding: "utf8",
    timeout: 500,
  })
    .trim()
    .split("\n");
  expect(rows).toHaveLength(2);
  return rows.map((row) => {
    const [group, state] = row.trim().split(/\s+/);
    expect(Number(group)).toBe(supervisor);
    return state?.[0];
  });
}

// Todos os processos têm fim natural curto mesmo se a implementação regredir.
function tree() {
  writeFileSync(
    file("neto.sh"),
    `trap '' TERM HUP
echo $$ > neto
exec 1>&- 2>&-
sleep 0.6
echo vivo > tardia`,
  );
  writeFileSync(
    file("filho.sh"),
    `trap '' TERM HUP
echo $$ > filho
exec 1>&- 2>&-
/bin/sh neto.sh &
wait`,
  );
  return `echo $$ > pai
/bin/sh filho.sh &
i=0
while [ ! -s neto ] && [ $i -lt 80 ]; do sleep 0.01; i=$((i+1)); done`;
}

describe.skipIf(process.platform !== "darwin")("grupo privado no macOS", () => {
  it("drena as duas saídas, preserva o código do shell e trunca sob excesso", async () => {
    await expect(
      runMacCommand({ root, command: "printf out; printf err >&2; exit 7", timeoutMs }),
    ).resolves.toEqual({
      stdout: "out",
      stderr: "err",
      exitCode: 7,
      truncated: false,
    });
    const result = await runMacCommand({
      root,
      command: `node -e 'console.log("o".repeat(500000));console.error("e".repeat(500000))'`,
      timeoutMs,
    });
    expect(result.stdout).toBe("o".repeat(50000));
    expect(result.stderr).toBe("e".repeat(50000));
    expect(result.truncated).toBe(true);
  });

  it("conserva escrita restrita, ambiente mínimo e recusa de rede no comando supervisionado", async () => {
    vi.stubEnv("LOHRA_CICLO_CANARY", "nao-copiar");
    writeFileSync(
      file("limites.cjs"),
      `const fs=require("node:fs"), assert=require("node:assert/strict");
assert.equal(process.env.LOHRA_CICLO_CANARY,undefined);
assert.equal(process.env.HOME,process.cwd());
assert.equal(process.env.TMPDIR,process.cwd());
assert.throws(()=>fs.accessSync("/dev/null",fs.constants.W_OK),{code:"EPERM"});
const server=require("node:net").createServer();
server.once("error",e=>{assert.equal(e.code,"EPERM");fs.writeFileSync("recibo","ok")});
server.listen(0,"127.0.0.1",()=>{server.close();throw Error("porta liberada")});`,
    );
    const result = await runMacCommand({ root, command: "node limites.cjs", timeoutMs });
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(readFileSync(file("recibo"), "utf8")).toBe("ok");
  });

  it("impede que o descendente mude de grupo ou sessão, inclusive via spawn detached", async () => {
    writeFileSync(
      file("grupo.pl"),
      `use POSIX;
POSIX::setsid() == -1 && $!{EPERM} or die "setsid permitido";
!defined(POSIX::setpgid(0,0)) && $!{EPERM} or die "setpgid permitido";
print "grupo";`,
    );
    writeFileSync(
      file("spawn.cjs"),
      `const {spawnSync}=require("node:child_process");
for (const detached of [false,true]) {
  const p=spawnSync(process.execPath,["-e","process.exit(0)"],{detached,stdio:"pipe"});
  if (p.error?.code !== "EPERM") throw Error("spawn permitido");
}
console.log(" restrito");`,
    );
    const result = await runMacCommand({
      root,
      command: `/bin/sh -c '/usr/bin/perl grupo.pl && node spawn.cjs'`,
      timeoutMs,
    });
    expect(result).toMatchObject({ exitCode: 0, stdout: "grupo restrito\n", stderr: "" });
  });

  it("encerra filho e neto com TERM ignorado mesmo após saída normal do pai e preserva testemunha", async () => {
    const witness = spawn(
      process.execPath,
      [
        "-e",
        'setTimeout(()=>process.exit(2),4000).unref();process.stdin.once("data",()=>require("node:fs").writeFileSync("testemunha","ok"))',
      ],
      { cwd: root, stdio: ["pipe", "ignore", "ignore"] },
    );
    const witnessDone = once(witness, "exit");
    try {
      const result = await runMacCommand({ root, command: tree() + "\nexit 0", timeoutMs });
      expect(result.exitCode).toBe(0);
      for (const name of ["pai", "filho", "neto"]) assertGone(name);
      expect(witness.exitCode).toBeNull();
      await delay(650);
      expect(existsSync(file("tardia"))).toBe(false);
    } finally {
      witness.stdin.end("ok");
      expect(await witnessDone).toEqual([0, null]);
    }
    expect(readFileSync(file("testemunha"), "utf8")).toBe("ok");
  });

  it("cancela durante o trabalho e encerra a árvore", async () => {
    const cancel = new AbortController();
    const running = runMacCommand({
      root,
      command: tree() + "\nwait",
      signal: cancel.signal,
      timeoutMs,
    });
    const rejected = expect(running).rejects.toThrow(/^command cancelled$/);
    await waitFor("neto");
    cancel.abort();
    await rejected;
    for (const name of ["pai", "filho", "neto"]) assertGone(name);
    await delay(650);
    expect(existsSync(file("tardia"))).toBe(false);
  });

  it("limita um comando que ignora TERM e confirma o encerramento", async () => {
    const start = process.hrtime.bigint();
    await expect(
      runMacCommand({ root, command: "trap '' TERM; echo $$ > pai; sleep 5", timeoutMs }),
    ).rejects.toThrow(/^command timed out(?: after \d+ms)?$/);
    assertDuration(start);
    assertGone("pai");
  });

  it("pausa e retoma só o grupo criado pelo teste, atravessando o prazo", async () => {
    const start = process.hrtime.bigint();
    const running = runMacCommand({
      root,
      command: "echo $$ > pronto; sleep 5; echo vivo > tardia",
      timeoutMs,
    });
    const rejected = expect(running).rejects.toThrow(/^command timed out(?: after \d+ms)?$/);
    try {
      const shell = await waitFor("pronto", timeoutMs);
      const helper = vi.mocked(spawn).mock.results[0]?.value as ChildProcess;
      const pgid = helper.pid;
      const runningGroup = () => helper.exitCode === null && helper.signalCode === null;
      if (!pgid || pgid <= 1 || !runningGroup()) throw new Error("supervisor ausente");
      groupStates(pgid, shell);
      expect(elapsedMs(start)).toBeLessThan(timeoutMs);
      process.kill(-pgid, "SIGSTOP");
      try {
        await delay(Math.max(0, timeoutMs + 150 - elapsedMs(start)));
        expect(groupStates(pgid, shell)).toEqual(["T", "T"]);
      } finally {
        if (runningGroup()) process.kill(-pgid, "SIGCONT");
      }
    } finally {
      await rejected;
    }
    assertDuration(start);
    assertGone("pronto");
    expect(existsSync(file("tardia"))).toBe(false);
  });
});
