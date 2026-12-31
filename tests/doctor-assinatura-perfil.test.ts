import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { authPath, tokenPath, writeConfig, writeTokens } from "../src/auth/store.js";
import type { AuthPreference } from "../src/auth/types.js";
import { runCli } from "../src/cli.js";
import type { DoctorPayload } from "../src/doctor/model.js";
import { fixtureRoot } from "./helpers/windows-auth-fixtures.js";

interface Setup {
  readonly base: boolean;
  readonly profile: boolean | "inherited" | null;
  readonly preference?: AuthPreference;
  readonly key?: boolean;
}

async function doctor({ base, profile, preference = "auto", key = false }: Setup) {
  const root = fixtureRoot("lohra-doctor-1260-");
  const home = join(root, ".lohra");
  const target = profile === null ? home : join(home, "profiles", "demo");
  writeConfig(home, {
    authMode: base ? "subscription" : "api_key",
    acknowledgedTosRisk: base,
    preference: "auto",
  });
  if (typeof profile === "boolean") {
    writeConfig(target, {
      authMode: profile ? "subscription" : "api_key",
      acknowledgedTosRisk: profile,
      preference,
    });
  }
  writeTokens(target, {
    accessToken: "fixture-access-1260",
    refreshToken: "fixture-refresh-1260",
    accountId: "fixture-account-1260",
    expiresAt: 4_000_000_000,
  });
  const files = [authPath(home), authPath(target), tokenPath(target)];
  const contents = () =>
    files.map((file) => (existsSync(file) ? readFileSync(file, "utf8") : null));
  const before = contents();
  async function run(flags: string[]) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const args = profile === null ? [] : ["--profile", "demo"];
    const code = await runCli(["doctor", ...args, ...flags], {
      environment: {
        HOME: root,
        LOHRA_HOME: home,
        CODEX_HOME: join(root, "codex"),
        LOHRA_MODEL_OPENAI_CODEX: "demo",
        PATH: root,
        ...(key ? { ANTHROPIC_API_KEY: "fixture-key-1260" } : {}),
      },
      stdout: (value) => stdout.push(value),
      stderr: (value) => stderr.push(value),
      probeOllama: () => Promise.resolve(false),
    });
    expect(stderr).toEqual([]);
    const output = stdout.join("");
    expect(output).not.toContain("fixture-");
    expect(contents()).toEqual(before);
    return { code, output };
  }
  const json = await run(["--json"]);
  const text = await run([]);
  const report = JSON.parse(json.output) as DoctorPayload;
  expect(json.code).toBe(report.exit_code);
  expect(text.code).toBe(report.exit_code);
  const check = report.checks.find((entry) => entry.name === "profile");
  if (!check) throw new Error("missing profile check");
  expect(text.output).toContain(check.detail);
  if (check.remedy) expect(text.output).toContain(`→ ${check.remedy}`);
  return { report, check, text: text.output };
}

it.each([
  {
    profile: true,
    key: false,
    preference: "auto",
    route: "subscription",
    provider: "openai-codex",
  },
  { profile: true, key: true, preference: "auto", route: "subscription", provider: "openai-codex" },
  { profile: true, key: false, preference: "api_key", route: "api_key", provider: null },
  { profile: true, key: true, preference: "api_key", route: "api_key", provider: "anthropic" },
  { profile: false, key: false, preference: "auto", route: "api_key", provider: null },
  { profile: false, key: true, preference: "auto", route: "api_key", provider: "anthropic" },
  { profile: false, key: true, preference: "subscription", route: "unusable", provider: null },
] as const)(
  "divergência no doctor com assinatura=$profile, chave=$key, preferência=$preference",
  async ({ profile, key, preference, route, provider }) => {
    const { report, check, text } = await doctor({ base: !profile, profile, key, preference });
    expect(report).toMatchObject({
      exit_code: provider === null ? 2 : 0,
      ok: provider !== null,
      environment: {
        subscription_divergence: true,
        subscription_active: profile,
        base_subscription_active: !profile,
        auth_route: route,
        has_api_key: key,
        chat_default_provider: provider,
      },
    });
    expect(report.checks.find((entry) => entry.name === "provider")?.state).toBe(
      provider === null ? "fail" : "ok",
    );
    expect(check.state).toBe("warn");
    expect(text).toMatch(/\[warn\] profile\s+/);
    expect(check.detail).toContain(
      profile ? "active in profile demo, off in base" : "off in profile demo, active in base",
    );
    expect(check.detail).toContain(`route=${route}`);
    expect(check.detail).toContain(key ? "API key present" : "no API key");
    expect(check.remedy).toContain("match the base");
    expect(check.remedy).toContain(`lohra auth ${profile ? "disable" : "enable"} --profile demo`);
    expect(text).not.toMatch(/bills|paid API key|charged|API keys are used/i);
    if (profile) expect(text).not.toMatch(/auth enable|no subscription/);
  },
);

it.each([
  { base: true, profile: "inherited" },
  { base: true, profile: true },
  { base: false, profile: false },
  { base: true, profile: null },
  { base: false, profile: null },
] as const)(
  "sem divergência no doctor com base=$base e perfil=$profile",
  async ({ base, profile }) => {
    const { report, check, text } = await doctor({ base, profile, key: !base });
    expect(report).toMatchObject({
      exit_code: 0,
      ok: true,
      environment: {
        active_profile: profile === null ? null : "demo",
        subscription_divergence: false,
        auth_route: base ? "subscription" : "api_key",
        chat_default_provider: base ? "openai-codex" : "anthropic",
      },
    });
    expect(check).toMatchObject({ state: "ok", remedy: "" });
    expect(text).not.toMatch(/\[warn\] profile/);
  },
);
