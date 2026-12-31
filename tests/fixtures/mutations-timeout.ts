import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

async function waitForTimeoutFixture(dir: string): Promise<void> {
  const pidPath = join(dir, "child.pid");
  const donePath = join(dir, "child.done");
  const startDeadline = Date.now() + 6_000;
  while (!existsSync(pidPath) && Date.now() < startDeadline) await delay(50);
  if (!existsSync(pidPath)) return;

  const pid = Number(readFileSync(pidPath, "utf8"));
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("TIMEOUT_FIXTURE_BAD_PID");
  const exitDeadline = Date.now() + 1_000;
  while (Date.now() < exitDeadline) {
    if (existsSync(donePath)) {
      try {
        process.kill(pid, 0);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === "ESRCH") return;
        throw cause;
      }
    }
    await delay(50);
  }
  throw new Error("TIMEOUT_FIXTURE_CHILD_STILL_RUNNING");
}

export function timeoutChildSource(dir: string): string {
  const stopPath = join(dir, "child.stop");
  return `const fs=require('node:fs');
    fs.writeFileSync(${JSON.stringify(join(dir, "child.pid"))},String(process.pid));
    let finished=false;
    const finish=()=>{
      if(finished)return;
      finished=true;
      clearInterval(tick);
      clearTimeout(fallback);
      fs.writeFileSync(${JSON.stringify(join(dir, "child.done"))},'done');
      process.exit(0);
    };
    const tick=setInterval(()=>{
      if(fs.existsSync(${JSON.stringify(stopPath)}))finish();
    },20);
    const fallback=setTimeout(finish,5000);`;
}

export async function withTimeoutFixture(
  dir: string,
  verify: (source: string) => void | Promise<void>,
  options: { readonly remove?: (path: string) => void; readonly exitTimeoutMs?: number } = {},
): Promise<void> {
  let assertionFault: unknown;
  try {
    await verify(timeoutChildSource(dir));
  } catch (cause) {
    assertionFault = cause;
  }
  try {
    writeFileSync(join(dir, "child.stop"), "stop", "utf8");
    if (process.platform === "win32") await waitForTimeoutFixture(dir);
    else if (options.remove) options.remove(dir);
    else rmSync(dir, { recursive: true });
  } catch (cleanupFault) {
    if (assertionFault !== undefined) {
      throw new AggregateError(
        [assertionFault, cleanupFault],
        "TIMEOUT_FIXTURE_AND_ASSERTION_FAILED",
        { cause: cleanupFault },
      );
    }
    throw cleanupFault;
  }
  if (assertionFault !== undefined) {
    if (assertionFault instanceof Error) throw assertionFault;
    throw new Error("TIMEOUT_ASSERTION_FAILED", { cause: assertionFault });
  }
}
