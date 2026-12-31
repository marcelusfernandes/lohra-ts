// Programa fixo para node -e, sem importar código da pasta autorizada.
// Roda em sessão nova (detached) e mantém a identidade do grupo mesmo
// após a saída do shell. Só ele, ainda vivo, envia sinais ao próprio grupo.
// Os programas restritos recebem os pipes de saída, nunca o canal IPC.
export const MAC_SUPERVISOR = String.raw`
const {execFile, spawn} = require("node:child_process");
const group = -process.pid;
if (process.platform !== "darwin" || !process.send || process.pid <= 1)
  throw new Error("invalid macOS supervisor");
process.kill(group, 0); // Este PID em uso só pode nomear o próprio grupo.

let stopping = false;
function finish(report) {
  if (stopping) return;
  stopping = true;
  // Inclusive em saída normal, com ou sem descendentes ou pipes abertos.
  // O supervisor também recebe o TERM e o KILL. Nunca sinaliza outro PID.
  setTimeout(() => {
    try {
      process.kill(group, "SIGKILL");
    } catch (error) {
      console.error("SIGKILL failed", error);
      process.exit(1);
    }
  }, 75);
  try {
    process.kill(group, "SIGTERM");
  } catch (e) {
    report = {kind:"error", message:"macOS cleanup failed: " + String(e)};
  }
  if (process.connected) process.send(report);
}
function fail(error) {
  finish({kind:"error", message:String(error).slice(0,4096)});
}
process.on("SIGTERM", () => fail("supervisor terminated"));
process.on("error", fail);
process.on("uncaughtException", fail);
process.on("disconnect", () => fail("parent disconnected"));
process.once("message", ({file,args,cwd,env,checks,until}) => {
  const deadline = BigInt(until);
  function expired() {
    if (process.hrtime.bigint() >= deadline) fail("command timed out");
    return stopping;
  }
  setInterval(expired, 25);
  function dispatch({command}) {
    if (expired()) return;
    const shell = spawn(file, [...args, "/bin/sh", "-c", "--", command], {
      cwd, env, stdio: ["ignore", "inherit", "inherit"]
    });
    shell.once("error", fail);
    // Esperar "close" aqui poderia bloquear nos descritores dos netos.
    shell.once("exit", (code, signal) => finish({kind:"exit",code,signal}));
  }
  function check(index) {
    if (expired()) return;
    if (index === checks.length) {
      process.once("message", dispatch);
      process.send("ready");
      return;
    }
    execFile(file, [...args, ...checks[index]], {
      cwd, env, encoding:"utf8", timeout:2000, killSignal:"SIGKILL", maxBuffer:4096
    }, (error, stdout, stderr) => {
      if (error || stderr || stdout !== "supported\n")
        return fail("macOS sandbox probe failed: " + (stderr || error || "unexpected output"));
      check(index + 1);
    });
  }
  check(0);
});
`;
