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
  readonly override?: string;
  readonly ollamaReady?: boolean;
}

async function doctor({
  base,
  profile,
  preference = "auto",
  key = false,
  override,
  ollamaReady = false,
}: Setup) {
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
        ...(override ? { LOHRA_PROVIDER: override } : {}),
        ...(key ? { ANTHROPIC_API_KEY: "fixture-key-1260" } : {}),
      },
      stdout: (value) => stdout.push(value),
      stderr: (value) => stderr.push(value),
      probeOllama: () =>
        Promise.resolve(
          ollamaReady
            ? { alive: true, detail: "", models: ["demo"], url: "http://localhost:11434/api/tags" }
            : false,
        ),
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
  const providerCheck = report.checks.find((entry) => entry.name === "provider");
  if (!providerCheck) throw new Error("missing provider check");
  expect(text.output).toContain(providerCheck.detail);
  if (providerCheck.remedy) expect(text.output).toContain(`→ ${providerCheck.remedy}`);
  return { report, check, providerCheck, text: text.output };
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

// A única chave da matriz é a da Anthropic. Sua presença não diz nada
// sobre a disponibilidade da chave para outro provedor explícito.
for (const profile of [true, false]) {
  const setup = {
    base: !profile,
    profile,
    preference: profile ? "api_key" : "auto",
  } as const;
  it.each([
    { override: "anthropic", key: false, status: "API key missing for anthropic" },
    { override: "anthropic", key: true, status: "API key present for anthropic" },
    { override: "openai", key: true, status: "API key missing for openai" },
    { override: "ollama", key: false, status: "" },
  ])(
    `assinatura=${String(profile)}, LOHRA_PROVIDER=$override, chave Anthropic=$key`,
    async ({ override, key, status }) => {
      const { report, check, providerCheck, text } = await doctor({ ...setup, override, key });
      expect(report).toMatchObject({
        exit_code: 0,
        ok: true,
        environment: {
          auth_route: "api_key",
          chat_default_provider: override,
          detected_provider: override,
          provider_origin: "env-var",
          provider_error: null,
          has_api_key: key,
          subscription_divergence: true,
        },
      });
      expect(check.state).toBe("warn");
      expect(check.detail).toContain(key ? "API key present" : "no API key");
      expect(providerCheck.state).toBe("ok");
      expect(providerCheck.detail).toContain(`${override} selected by LOHRA_PROVIDER`);
      if (status) expect(providerCheck.detail).toContain(status);
      else expect(providerCheck.detail).not.toContain("API key");
      expect(text).not.toMatch(/from api-key|undefined|bills|paid API key/i);
    },
  );

  it.each([false, true])(
    `assinatura=${String(profile)}, LOHRA_PROVIDER inválido, chave Anthropic=%s`,
    async (key) => {
      const { report, check, providerCheck, text } = await doctor({
        ...setup,
        override: "bad",
        key,
      });
      expect(report).toMatchObject({
        exit_code: 2,
        ok: false,
        environment: {
          auth_route: "api_key",
          chat_default_provider: null,
          detected_provider: null,
          has_api_key: key,
          subscription_divergence: true,
        },
      });
      expect(report.environment.provider_error).toContain("unknown provider");
      expect(check.state).toBe("warn");
      expect(check.detail).toContain(key ? "API key present" : "no API key");
      expect(providerCheck.state).toBe("fail");
      expect(providerCheck.detail).toContain("unknown provider in LOHRA_PROVIDER");
      expect(providerCheck.remedy).toContain("LOHRA_PROVIDER");
      expect(providerCheck.detail).not.toContain("bad");
      expect(text).not.toMatch(/undefined|bills|paid API key/i);
      if (key) expect(providerCheck.detail).not.toContain("no API key");
    },
  );
}

it("Ollama pronto preserva saída 0 e informa o erro da seleção, mesmo com chave", async () => {
  const { report, providerCheck, text } = await doctor({
    base: true,
    profile: false,
    override: "bad",
    key: true,
    ollamaReady: true,
  });
  expect(report).toMatchObject({
    exit_code: 0,
    ok: true,
    environment: { chat_default_provider: null, has_api_key: true },
  });
  expect(providerCheck.state).toBe("ok");
  expect(providerCheck.detail).toContain("unknown provider in LOHRA_PROVIDER");
  expect(providerCheck.detail).toContain("ollama");
  expect(text).not.toContain("só pelo Ollama");
  expect(text).toContain("--provider ollama");
});

it.each(["anthropic", "bad"])(
  "assinatura automática mantém precedência sobre LOHRA_PROVIDER=%s",
  async (override) => {
    const { report, providerCheck } = await doctor({
      base: false,
      profile: true,
      override,
      key: true,
    });
    expect(report).toMatchObject({
      exit_code: 0,
      ok: true,
      environment: { auth_route: "subscription", chat_default_provider: "openai-codex" },
    });
    expect(providerCheck.state).toBe("ok");
    expect(providerCheck.detail).toContain("OpenAI/Codex subscription");
    expect(providerCheck.detail).not.toContain("LOHRA_PROVIDER");
  },
);

it("sem divergência, a seleção explícita mantém a mensagem de provedor existente", async () => {
  const { providerCheck, check } = await doctor({
    base: false,
    profile: false,
    override: "anthropic",
    key: true,
  });
  expect(check.state).toBe("ok");
  expect(providerCheck.detail).toBe("anthropic (from api-key: ANTHROPIC_API_KEY)");
});
