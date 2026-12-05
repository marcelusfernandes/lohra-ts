import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultCatalogClient } from "../src/catalog/catalog.js";
import { runCli, type CliIo } from "../src/cli.js";
import { TerminalInputError } from "../src/cli/terminal-io.js";
import { preferredModel } from "../src/providers/default-model.js";
import { readTiers } from "../src/workflow/tiers.js";

const small = "z-ai/glm-5.3-flash";
const medium = "google/gemini-3.8-flash";
const big = "openai/gpt-6.2-astra";
const coordinator = "openai/gpt-6.2-sol";
const all = [small, medium, big, coordinator];
const provider = "openrouter";
const manual = '{"small":"personal","execution":"small"}';
const mockCatalog = () => vi.spyOn(defaultCatalogClient, "get").mockResolvedValue(response(all));
let get: ReturnType<typeof mockCatalog>;
let home: string;
let path: string;
let environment: Record<string, string>;

function response(ids: string[], status = 200) {
  return { status, body: Buffer.from(JSON.stringify({ data: ids.map((id) => ({ id })) })) };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lohra-suggest-"));
  path = join(home, "workflow_tiers.json");
  environment = {
    LOHRA_HOME: home,
    CODEX_HOME: home,
    LOHRA_PROVIDER: "or",
    OPENAI_API_KEY: "other",
    OPENROUTER_API_KEY: "fixture-secret",
    LOHRA_MODEL_OPENROUTER: coordinator,
  };
  get = mockCatalog();
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

async function invoke(args: string[], overrides: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(["tiers", ...args], {
    environment,
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    probeOllama: () => Promise.resolve(false),
    ...overrides,
  });
  return { code, stdout: out.join(""), stderr: err.join("") };
}

function expectProposal(output: string) {
  for (const [tier, model] of Object.entries({ small, medium, big })) {
    expect(output).toContain(`${tier}: openrouter/${model}`);
  }
  expect(output).not.toContain("fixture-secret");
  expect(output).not.toContain(coordinator);
}

describe("tiers suggest through the CLI", () => {
  it.each([
    { source: "base", fromEnv: "", flag: "", selected: "" },
    { source: "process", fromEnv: "local", flag: "", selected: "local" },
    { source: "flag", fromEnv: "local", flag: "chosen", selected: "chosen" },
  ])(
    "keeps every suggested command on the resolved $source profile",
    async ({ fromEnv, flag, selected }) => {
      writeFileSync(join(home, ".env"), "LOHRA_PROFILE=demo\n");
      const io = {
        environment: fromEnv ? { ...environment, LOHRA_PROFILE: fromEnv } : environment,
      };
      const flags = flag ? ["--profile", flag] : [];
      const target = selected ? join(home, "profiles", selected, "workflow_tiers.json") : path;
      const suffix = selected ? ` --profile ${selected}` : "";
      const preview = await invoke(["suggest", ...flags, "--no-input"], io);
      const created = await invoke(["suggest", ...flags, "--yes"], io);
      const existing = await invoke(["suggest", ...flags, "--yes"], io);
      expect([preview.code, created.code, existing.code]).toEqual([0, 0, 2]);
      expect(preview.stdout).toContain(target);
      expect.soft(preview.stdout).toContain(`lohra tiers suggest${suffix} --yes\n`);
      for (const result of [created, existing]) {
        expect(result.stdout).toContain(target);
        expect.soft(result.stdout).toContain(`lohra tiers list${suffix}\n`);
      }
      expect(existsSync(target)).toBe(true);
      expect(existsSync(join(home, "profiles", "demo"))).toBe(false);
    },
  );

  it("never copies an unvalidated profile from the env file into a shell command", async () => {
    writeFileSync(join(home, ".env"), "LOHRA_PROFILE=bad --other-option\n");
    const result = await invoke(["suggest", "--no-input"]);
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("--other-option");
  });

  it.each([["--no-input"], ["--no-input", "--yes"], ["--yes", "--no-input"]])(
    "previews only the selected route with %s",
    async (...flags) => {
      const readLine = vi.fn(() => "yes");
      const result = await invoke(["suggest", ...flags], { isTty: true, readLine });
      expect(result.code).toBe(0);
      expectProposal(result.stdout);
      expect(result.stdout).toContain("workflow_tiers.json");
      expect(readLine).not.toHaveBeenCalled();
      expect(get).toHaveBeenCalledTimes(1);
      expect(get.mock.calls[0]?.[0]).toBe("https://openrouter.ai/api/v1/models");
      expect(readdirSync(home)).toEqual([]);
    },
  );

  it("creates only the selected profile with --yes, leaving coordinator selection independent", async () => {
    const result = await invoke(["suggest", "--profile", "clean", "--yes"]);
    expect(result.code).toBe(0);
    expectProposal(result.stdout);
    expect(result.stdout).toContain("lohra tiers list");
    expect(readTiers(join(home, "profiles", "clean", "workflow_tiers.json"))).toEqual({
      small: { provider, model: small },
      medium: { provider, model: medium },
      big: { provider, model: big },
    });
    expect(existsSync(path)).toBe(false);
    const list = await invoke(["list", "--profile", "clean"]);
    expect(list.code).toBe(0);
    expectProposal(list.stdout);
    expect(get).toHaveBeenCalledTimes(1);
    expect(preferredModel({ name: provider }, environment)).toBe(coordinator);
  });

  it("shows what will be created before a positive answer, then saves", async () => {
    const log: string[] = [];
    const result = await invoke(["suggest"], {
      isTty: true,
      stdout: (s) => log.push(s),
      stderr: (s) => log.push(s),
      readLine: () => {
        expectProposal(log.join(""));
        expect(log.join("")).toContain(path);
        expect(existsSync(path)).toBe(false);
        return " Y ";
      },
    });
    expect(result.code).toBe(0);
    expectProposal((await invoke(["list"])).stdout);
  });

  it.each(["", "no", "yesterday"])("declines %j without creating anything", async (answer) => {
    const readLine = vi.fn(() => answer);
    const result = await invoke(["suggest"], { isTty: true, readLine });
    expect(readLine).toHaveBeenCalledTimes(1);
    expect(result.stdout + result.stderr).toContain("not written");
    expect(existsSync(path)).toBe(false);
  });

  it("refuses noninteractive input and reports EOF", async () => {
    const readLine = vi.fn(() => "yes");
    const result = await invoke(["suggest"], { isTty: false, readLine });
    expect(result.code).toBe(2);
    expectProposal(result.stdout);
    expect(result.stdout + result.stderr).toContain("--yes");
    expect(readLine).not.toHaveBeenCalled();
    const ended = await invoke(["suggest"], {
      isTty: true,
      readLine: () => {
        throw new TerminalInputError("EOF");
      },
    });
    expect(ended.code).not.toBe(0);
    expect(ended.stderr).toContain("EOF");
    expect(existsSync(path)).toBe(false);
  });

  it.each([manual, "[", ""])("preserves existing bytes %j even with --yes", async (content) => {
    writeFileSync(path, content);
    const result = await invoke(["suggest", "--yes"]);
    expect(result.stdout + result.stderr).toContain("lohra tiers list");
    expect(result.stdout + result.stderr).toContain("already exists");
    expect(readFileSync(path, "utf8")).toBe(content);
    expect(readdirSync(home)).toEqual(["workflow_tiers.json"]);
  });

  it("never clobbers a file created during confirmation", async () => {
    const result = await invoke(["suggest"], {
      isTty: true,
      readLine: () => {
        writeFileSync(path, manual);
        return "yes";
      },
    });
    expect(result.stdout + result.stderr).toContain("already exists");
    expect(result.stdout + result.stderr).not.toContain("template");
    expect(readFileSync(path, "utf8")).toBe(manual);
    expect(readdirSync(home)).toEqual(["workflow_tiers.json"]);
  });

  it("does not retry a failed publish by writing the target directly", async () => {
    mkdirSync(join(home, "profiles"));
    writeFileSync(join(home, "profiles", "blocked"), "keep");
    const result = await invoke(["suggest", "--yes", "--profile", "blocked"]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("blocked");
    expect(readFileSync(join(home, "profiles", "blocked"), "utf8")).toBe("keep");
  });

  it.each([
    [[], 200],
    [all, 503],
  ] as const)("reports an unusable listing", async (ids, status) => {
    get.mockResolvedValue(response([...ids], status));
    const result = await invoke(["suggest", "--yes"]);
    expect(result.code).not.toBe(0);
    expect(result.stdout + result.stderr).toContain(
      status === 503 ? "HTTP 503" : "no models listed",
    );
    expect(existsSync(path)).toBe(false);
  });

  it("explains missing levels without filling them from another provider or a more expensive level", async () => {
    get.mockResolvedValue(response([big]));
    const result = await invoke(["suggest", "--yes"]);
    expect(result.code).not.toBe(0);
    expect(result.stdout).toContain("small: no suitable");
    expect(result.stdout).toContain("medium: no suitable");
    expect(result.stdout).toContain(`big: openrouter/${big}`);
    expect(existsSync(path)).toBe(false);
  });

  it("honors inherited subscription routing and a profile's API key preference", async () => {
    const auth = (preference: string) =>
      JSON.stringify({
        openai: { auth_mode: "subscription", acknowledged_tos_risk: true, preference },
      });
    writeFileSync(join(home, "auth.json"), auth("auto"));
    writeFileSync(join(home, "config.toml"), 'model = "gpt-6.2-sol"\n');
    const args = ["suggest", "--yes", "--profile", "demo"];
    const sub = await invoke(args);
    expect(sub.stdout).toContain("medium: openai-codex/gpt-6.2-sol");
    expect(get).not.toHaveBeenCalled();
    const profile = join(home, "profiles", "demo");
    expect(existsSync(profile)).toBe(false);
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "auth.json"), auth("api_key"));
    const api = await invoke(args);
    expect(api.code).toBe(0);
    expectProposal(api.stdout);
  });

  it("rejects an inactive subscription preference without using other keys", async () => {
    writeFileSync(
      join(home, "auth.json"),
      JSON.stringify({ openai: { preference: "subscription" } }),
    );
    const result = await invoke(["suggest", "--yes"]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("subscription");
    expect(get).not.toHaveBeenCalled();
    expect(existsSync(path)).toBe(false);
  });

  it("reports absent and unknown providers without enumerating unrelated catalogs", async () => {
    for (const name of ["", "unknown-route"]) {
      const result = await invoke(["suggest", "--yes"], {
        environment: { LOHRA_HOME: home, LOHRA_PROVIDER: name },
      });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(name ? "unknown provider" : "no provider configured");
    }
    expect(get).not.toHaveBeenCalled();
    expect(existsSync(path)).toBe(false);
  });
});
