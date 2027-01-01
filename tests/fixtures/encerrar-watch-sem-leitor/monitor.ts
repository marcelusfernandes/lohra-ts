import { runWatchCommand } from "../../../src/commands/watch.js";

const [, , home, format] = process.argv;
if (!home) throw new Error("perfil descartável obrigatório");
const exit = await runWatchCommand(
  format === "json" ? ["--json"] : [],
  {
    environment: { LOHRA_HOME: home },
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
  true,
);
process.exitCode = exit;
