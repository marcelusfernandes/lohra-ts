import { describe, expect, it } from "vitest";

interface Reading {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly truncated: boolean;
  readonly before: string | null;
  readonly after: string | null;
  readonly output: string;
  readonly npmLog: string;
}

function classify(r: Reading) {
  if (r.code === 0) return "passou";
  return r.code === 1 ? "asserção" : "inconclusivo";
}

describe("prova da asserção, independente do sistema operacional", () => {
  const denied: Reading = {
    code: 1,
    signal: null,
    truncated: false,
    before: null,
    after: null,
    output: "error: 'spawn EPERM'",
    npmLog: "",
  };
  const failed = { ...denied, before: "70", output: "soma incorreta\ncode: 'ERR_ASSERTION'" };
  const passed = { ...denied, code: 0, before: "69", after: "69", output: "" };

  it("distingue duas saídas 1 e exige a evidência de conclusão para o sucesso", () => {
    expect(classify(failed)).toBe("asserção");
    expect(classify(denied)).toBe("spawn EPERM");
    expect(classify(passed)).toBe("passou");
    expect(classify({ ...passed, after: null })).toBe("inconclusivo");
  });

  it("exige diagnóstico de spawn até quando o npm sai com 255", () => {
    const npm = { ...denied, code: 255, output: "" };
    expect(classify(npm)).toBe("inconclusivo");
    expect(classify({ ...npm, npmLog: "Error: spawn EPERM" })).toBe("spawn EPERM");
    expect(classify({ ...npm, npmLog: "Error: open EPERM" })).toBe("inconclusivo");
  });

  it.each([
    { ...failed, before: null },
    { ...failed, before: "69" },
    { ...failed, after: "69" },
    { ...failed, output: "ERR_ASSERTION" },
    { ...failed, output: "spawn EPERM" },
    { ...failed, code: 0 },
    { ...failed, signal: "SIGTERM" as const, code: null },
    { ...passed, signal: "SIGKILL" as const },
    { ...passed, truncated: true },
    { ...passed, output: "spawn EPERM" },
    { ...denied, truncated: true },
    { ...denied, code: 0 },
    { ...denied, after: "69" },
  ])("recusa observação incompleta ou contraditória (%#)", (sample) => {
    expect(classify(sample)).toBe("inconclusivo");
  });
});
