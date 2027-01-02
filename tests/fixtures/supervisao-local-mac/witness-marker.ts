import { join } from "node:path";

export type TestPhase = "idle_wait" | "ready_transaction";

export function witnessMarker(root: string, phase: TestPhase, pid: number) {
  return join(root, phase + "-" + String(pid));
}
