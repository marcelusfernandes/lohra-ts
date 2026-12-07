import { describe, expect, it } from "vitest";

import { durableFromRow, durableRollup } from "../src/workflow/durable-view.js";

describe("delivery status on durable runs (#1105)", () => {
  it.each([
    ["complete", "validated", "validated"],
    ["failed", "failed", "failed"],
    ["complete", undefined, "unverified"],
    ["complete", "unknown", "unverified"],
    ["running", "validated", "unverified"],
    ["paused", "validated", "unverified"],
    ["cancelled", "validated", "unverified"],
    ["degraded", "validated", "unverified"],
  ])("reads %s with %s as %s", (status, delivery_status, expected) => {
    const view = durableFromRow({
      status,
      pause_payload_json: JSON.stringify({ delivery_status }),
    });
    expect(durableRollup(view, 0, false)).toHaveProperty("delivery_status", expected);
  });
});
