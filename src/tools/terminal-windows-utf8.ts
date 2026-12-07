import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { win32 } from "node:path";

// This process is already inside node-pty's private ConPTY. cmd snapshots the
// output page at startup for redirected builtins (dir, echo). Running chcp
// in the same /c line leaves their redirected bytes on the old OEM page.
const [, , executable, commandLine, faultPath] = process.argv;
if (!executable || !commandLine || !faultPath) throw new Error("missing terminal launch arguments");

try {
  const root = process.env.SystemRoot;
  if (!root || !/^[a-z]:\\/iu.test(root)) throw new Error("missing absolute Windows SystemRoot");
  // Never resolve a chcp.com supplied by the command's working directory.
  execFileSync(win32.join(root, "System32", "chcp.com"), ["65001"], { stdio: "ignore" });

  // Pass the same raw command line to one interpreter. A second shell would
  // reinterpret the caller's quotes, variables, carets and redirections.
  const result = spawnSync(executable, [commandLine], {
    windowsVerbatimArguments: true,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status === null) throw new Error("Windows shell terminated without exit status");
  process.exitCode = result.status;
} catch (error) {
  writeFileSync(faultPath, error instanceof Error ? error.message : String(error), "utf8");
  process.exitCode = 1;
}
