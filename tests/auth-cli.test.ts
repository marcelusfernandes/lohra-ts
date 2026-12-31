import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect } from "vitest";

import { fixtureRoot, itWithAcl as test } from "./helpers/windows-auth-fixtures.js";

import { writeConfig, writeTokens } from "../src/auth/store.js";
import { runCli, type CliIo } from "../src/cli.js";

const fixture = (): { home: string; codexHome: string; environment: Record<string, string> } => {
  const root = fixtureRoot("lohra-auth-cli-");
  const home = join(root, "home");
  const lohraHome = join(home, ".lohra");
  const codexHome = join(root, "codex");
  mkdirSync(home, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  return {
    home: lohraHome,
    codexHome,
    environment: {
      HOME: home,
      LOHRA_HOME: lohraHome,
      CODEX_HOME: codexHome,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      TZ: "UTC",
    },
  };
};

async function invoke(argv: readonly string[], environment: Record<string, string>) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIo = {
    environment,
    stdout: (value) => stdout.push(value),
    stderr: (value) => stderr.push(value),
    probeOllama: () => Promise.resolve(false),
  };
  const code = await runCli(argv, io);
  return { code, stdout: stdout.join(""), stderr: stderr.join("") };
}

describe("public auth surfaces", () => {
  test("renders insertion-order auth status and enables only with explicit acknowledgement", async () => {
    const value = fixture();
    expect(value.environment.LOHRA_HOME).toBe(value.home);
    const off = await invoke(["auth", "status", "--no-input"], value.environment);
    expect(off).toEqual({
      code: 0,
      stderr: "",
      stdout:
        '{\n  "mode": "api_key",\n  "active": false,\n  "preference": "auto",\n  "acknowledged_tos_risk": false,\n  "own_login": false,\n  "own_login_expired": null,\n  "codex_login_found": false,\n  "codex_token_expired": null,\n  "account_id": null\n}\n',
    });
    const refused = await invoke(["auth", "enable", "--no-input"], value.environment);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("requires `lohra auth enable --yes`");
    const enabled = await invoke(["auth", "enable", "--yes"], value.environment);
    expect(enabled.code).toBe(0);
    expect(enabled.stdout).toContain("subscription mode enabled (OpenAI/Codex)");
  });

  test("matches the two subscription chat failures before transport", async () => {
    const value = fixture();
    writeConfig(value.home, {
      authMode: "subscription",
      acknowledgedTosRisk: true,
      preference: "auto",
    });
    const noLogin = await invoke(["chat", "fixture", "--json", "--no-input"], value.environment);
    expect(noLogin.code).toBe(2);
    // #998: sem config.toml nem models_cache.json no CODEX_HOME do fixture,
    // não há modelo do Codex a ecoar — nunca um nome fixo.
    expect(JSON.parse(noLogin.stdout)).toMatchObject({
      model: null,
      completed: false,
      api_calls: 0,
    });
    expect(noLogin.stderr).toContain("subscription mode: not logged in");

    writeConfig(value.home, {
      authMode: "api_key",
      acknowledgedTosRisk: false,
      preference: "subscription",
    });
    const inactive = await invoke(["chat", "fixture", "--json", "--no-input"], value.environment);
    expect(inactive.code).toBe(2);
    expect(inactive.stderr).toContain("preference=subscription");
    expect(JSON.parse(inactive.stdout)).toMatchObject({ model: null, api_calls: 0 });
  });

  test("keeps the serve gate unconditional and exposes the configured Codex model offline", async () => {
    const value = fixture();
    writeConfig(value.home, {
      authMode: "subscription",
      acknowledgedTosRisk: true,
      preference: "api_key",
    });
    const served = await invoke(["serve"], value.environment);
    expect(served.code).toBe(2);
    expect(served.stderr).toContain("gate is unconditional");

    writeFileSync(join(value.codexHome, "config.toml"), 'model = "gpt-eval-t05"\n');
    const models = await invoke(
      ["models", "--provider", "openai-codex", "--json"],
      value.environment,
    );
    expect(models.code).toBe(0);
    const modelsPayload = JSON.parse(models.stdout) as {
      readonly providers: readonly unknown[];
    };
    expect(modelsPayload.providers[0]).toEqual({
      provider: "openai-codex",
      source: "config",
      total: 1,
      models: ["gpt-eval-t05"],
      detail: "subscription; no live listing — model from the Codex config or catalog",
    });
  });

  function ownLoginFixture() {
    const value = fixture();
    writeConfig(value.home, {
      authMode: "subscription",
      acknowledgedTosRisk: true,
      preference: "auto",
    });
    writeTokens(value.home, {
      accessToken: "DUMMY-T05-ACCESS",
      refreshToken: "DUMMY-T05-REFRESH",
      accountId: "ACCT-T05-DUMMY",
      expiresAt: 2_000_000_000,
    });
    return value;
  }

  // #1005: runChat resolve o modelo após obter as credenciais, inclusive com OAuth
  // próprio (tests/chat-codex-default-model.test.ts). Login válido não basta.
  test("doctor rejects a valid own login without a Codex model", async () => {
    const value = ownLoginFixture();
    const doctor = await invoke(["doctor", "--json"], value.environment);
    expect(doctor.code).toBe(2);
    const payload = JSON.parse(doctor.stdout) as {
      checks: { name: string; state: string; remedy: string }[];
    };
    expect(payload).toMatchObject({
      ok: false,
      exit_code: 2,
      environment: { auth_route: "subscription", usable: false },
    });
    const failures = payload.checks.filter((check) => check.state === "fail");
    expect(failures).toMatchObject([{ name: "codex_model" }]);
    expect(failures[0]?.remedy).toContain("--model");
  });

  test("doctor reports a fixed future own login without writing", async () => {
    const value = ownLoginFixture();
    writeFileSync(join(value.codexHome, "config.toml"), 'model = "fixture-model"\n');
    const doctor = await invoke(["doctor", "--json"], value.environment);
    const payload = JSON.parse(doctor.stdout) as {
      readonly environment: Record<string, unknown>;
      readonly checks: readonly { readonly detail: string }[];
    };
    expect(doctor.code).toBe(0);
    expect(payload.environment).toMatchObject({
      subscription_active: true,
      auth_route: "subscription",
      usable: true,
    });
    expect(payload.checks.slice(0, 3).map((check) => check.detail)).toEqual([
      "OpenAI/Codex subscription (opt-in, ToS-gray)",
      `active (OpenAI/Codex) — ${join(value.home, "auth.json")}`,
      "own OAuth token valid until 2033-05-18 03:33",
    ]);
  });
});
