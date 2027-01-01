import { expect } from "vitest";
import { Delegation } from "../../../src/orchestration/delegation-activity.js";
import { openStateForEnvironment } from "../../../src/state/connection.js";
import { readProfileActivity } from "../../../src/watch/reader.js";

export async function exerciseObservationScopes(home: string) {
  const { openActivityHost } = await import("../../../src/watch/host-integration.js");
  const environment = { LOHRA_HOME: home };
  const db = openStateForEnvironment(environment);
  const host = openActivityHost(db, environment);
  try {
    if (!host) throw new Error("registro controlado indisponível");
    await host.run("raiz-ficticia-a", async () => {
      const child = Delegation.assign(host.delegation);
      if (!child) throw new Error("vínculo artificial ausente");
      await host.run("raiz-ficticia-b", async () => {
        expect(child.collect(true)).toBeUndefined();
        await Promise.resolve();
      });
      child.collect(true)?.();
    });
    await host.run("raiz-ficticia-b", () => Promise.resolve());
  } finally {
    await host?.close();
    db.close();
  }

  const page = readProfileActivity({ environment });
  const roots =
    page?.events.filter((event) => event.subject === "task" && event.relation === "root") ?? [];
  const assigned = roots.filter((event) => event.phase === "assigned");
  expect(assigned).toHaveLength(3);
  const [a, b, secondB] = assigned;
  expect(a?.session).not.toBe(b?.session);
  expect(secondB?.session).toBe(b?.session);
  expect(roots.filter((event) => event.phase === "completed").map((event) => event.turn)).toEqual([
    b?.turn,
    a?.turn,
    secondB?.turn,
  ]);
  const links = roots.filter((event) => "child" in event);
  expect(links.map((event) => [event.phase, event.session, event.turn])).toEqual([
    ["waiting", a?.session, a?.turn],
    ["collected", a?.session, a?.turn],
  ]);
  expect(new Set(roots.map((event) => event.origin)).size).toBe(1);
}
