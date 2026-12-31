import { join } from "node:path";

import { afterEach, expect, vi } from "vitest";

import { fixtureRoot, itWithAcl as test } from "./helpers/windows-auth-fixtures.js";
import { enable, resolveCredentials, TokenPersistError } from "../src/auth/index.js";
import * as store from "../src/auth/store.js";
import { runAuth } from "../src/commands/auth.js";
import { runChat } from "../src/commands/chat.js";

const fresh = { access_token: "fake-access", refresh_token: "fake-refresh", expires_in: 3600 };
const acl =
  "Windows DACL grants access to unapproved identities: FakeGroup. Move or rename this path so Lohra recreates it protected";

function fixture(expired: boolean, cause = new Error(acl)) {
  const cwd = fixtureRoot("lohra-oauth-causa-");
  const home = join(cwd, ".lohra");
  enable(home);
  if (expired) {
    store.writeTokens(home, {
      accessToken: "old-access",
      refreshToken: "old-refresh",
      accountId: "fake-account",
      expiresAt: 1,
    });
  }
  const failure = new Error(`Could not save private credentials at ${store.tokenPath(home)}`, {
    cause,
  });
  vi.spyOn(store, "writeTokens").mockImplementation(() => {
    throw failure;
  });
  return { home, cwd, codexHome: join(cwd, ".codex"), failure };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("auth login reports the rejected write and its ACL guidance (#967)", async () => {
  const { home, codexHome, failure } = fixture(false);
  const replies = [{ user_code: "fake-code" }, { authorization_code: "fake-auth" }, fresh];
  const result = await runAuth({
    home,
    codexHome,
    action: "login",
    assumeYes: true,
    noInput: false,
    isTty: true,
    post: () => Promise.resolve([200, replies.shift()]),
  });
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).not.toMatch(/fake-access|fake-refresh|fake-auth/);
  expect(result.stderr).toContain(`error: login failed: ${failure.message}\ncaused by: ${acl}\n`);
});

test("refresh preserves the original write failure as cause (#967)", async () => {
  const { home, codexHome, failure } = fixture(true);
  const error: unknown = await resolveCredentials(home, {
    codexHome,
    oauthPost: () => Promise.resolve([200, fresh]),
  }).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(TokenPersistError);
  expect((error as Error).cause).toBe(failure);
});

test("a wrapped disk failure keeps recovery guidance for a rotated token (#967)", async () => {
  const disk = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  const { home, codexHome, failure } = fixture(true, disk);
  const error: unknown = await resolveCredentials(home, {
    codexHome,
    oauthPost: () => Promise.resolve([200, fresh]),
  }).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(TokenPersistError);
  expect((error as Error).cause).toBe(failure);
  expect((error as Error).message).toContain("check permissions/disk space");
  expect((error as Error).message).toContain("run `lohra auth login` again");
});

for (const json of [true, false]) {
  test(`chat reports ACL guidance after refresh (${json ? "JSON" : "text"}, #967)`, async () => {
    const { home, cwd, codexHome, failure } = fixture(true);
    const post = vi.fn(() => Promise.resolve({ status: 200, json: () => Promise.resolve(fresh) }));
    vi.stubGlobal("fetch", post);
    const result = await runChat({
      home,
      cwd,
      codexHome,
      input: "oi",
      environment: {},
      flags: json ? new Map([["--json", true]]) : new Map(),
    });
    expect(post).toHaveBeenCalledTimes(1);
    expect(result.code).toBe(2);
    expect(result.stderr.split(failure.message)).toHaveLength(2);
    expect(result.stderr + result.stdout).not.toMatch(/(?:old|fake)-(?:access|refresh|account)/);
    expect(store.readTokens(home)?.accessToken).toBe("old-access");
    expect(result.stderr).toContain(`caused by: ${acl}`);
    expect(result.stderr).not.toContain("check permissions/disk space");
    expect(result.stderr).not.toContain("lohra auth login");
    if (json) {
      const envelope = JSON.parse(result.stdout) as { error: string };
      expect(envelope).toMatchObject({
        completed: false,
        api_calls: 0,
        tool_calls: [],
        model: null,
      });
      expect(envelope.error).toContain(acl);
      expect(result.stderr).toBe(`${envelope.error}\n`);
    }
  });
}

test("a failed OAuth request keeps its short message and does not expose the response (#967)", async () => {
  const { home, codexHome } = fixture(false);
  const result = await runAuth({
    home,
    codexHome,
    action: "login",
    assumeYes: true,
    noInput: false,
    isTty: true,
    post: () => Promise.reject(new Error("fake-access", { cause: new Error("fake-refresh") })),
  });
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("login failed: oauth request failed (Error)\n");
});

// Windows aggregates a failed creation with inconclusive cleanup. Only the
// primary error tells us whether the user should check the disk or the ACL.
for (const diskFirst of [true, false]) {
  test(`chat keeps the primary ${diskFirst ? "EIO" : "ACL"} guidance when Windows cleanup fails (#967)`, async () => {
    const disk = Object.assign(new Error("injected auth EIO failure"), { code: "EIO" });
    const primary = diskFirst ? disk : new Error(acl);
    const cleanup = diskFirst ? new Error("Windows cleanup inconclusive") : disk;
    const aggregate = new AggregateError(
      [primary, cleanup],
      "Windows protection and cleanup failed",
      {
        cause: primary,
      },
    );
    const { home, cwd, codexHome, failure } = fixture(true, aggregate);
    const post = vi.fn(() => Promise.resolve({ status: 200, json: () => Promise.resolve(fresh) }));
    vi.stubGlobal("fetch", post);
    const result = await runChat({
      home,
      cwd,
      codexHome,
      input: "oi",
      environment: {},
      flags: new Map([["--json", true]]),
    });
    expect(post).toHaveBeenCalledTimes(1);
    expect(result.code).toBe(2);
    const { error } = JSON.parse(result.stdout) as { error: string };
    expect(result.stderr).toBe(`${error}\n`);
    expect(error).toContain(failure.message);
    expect(error.split(primary.message)).toHaveLength(2);
    expect(error).toContain(cleanup.message);
    expect(error).not.toMatch(/(?:old|fake)-(?:access|refresh|account)/);
    if (diskFirst) {
      expect(error).toContain("check permissions/disk space");
      expect(error).toContain("run `lohra auth login` again");
    } else {
      expect(error).not.toContain("check permissions/disk space");
      expect(error).not.toContain("lohra auth login");
    }
  });
}
