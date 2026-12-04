import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runCli } from "../src/cli.js";
import * as envFile from "../src/config/env-file.js";
import { openRouterTurn } from "../src/conversation/openrouter-trace.js";
import { NativeChatHttpPort } from "../src/transports/index.js";

const enabled = { LOHRA_OPENROUTER_TRACE: "1" };
const origin = "https://jp.cloud.langfuse.com";
const keys = "LANGFUSE_PUBLIC_KEY=file-public\nexport LANGFUSE_SECRET_KEY='file-secret'";
const valid = `${keys}\nLANGFUSE_HOST=${origin}/\n`;
const post = vi.fn<typeof fetch>();
const warn = vi.fn();
let root: string;
let base: string;

function provision(dir: string, contents = valid) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".langfuse.env"), contents);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lohra-private-"));
  base = join(root, "custom");
  vi.stubGlobal("fetch", post.mockResolvedValue(new Response(null)));
  vi.spyOn(console, "warn").mockImplementation(warn);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  rmSync(root, { recursive: true, force: true });
});

async function turn(environment: Record<string, string>) {
  const { trace, langfuse } = openRouterTurn("openrouter", "session", { environment });
  const broadcast = trace(1).openRouterTrace;
  expect(broadcast).toBeDefined();
  await langfuse?.tool(new AbortController().signal, () => Promise.resolve({ content: "ok" }));
  await langfuse?.close();
  return broadcast?.trace.trace_id;
}

function checkExport(url: string, pair: string, traceId: string | undefined) {
  expect(post).toHaveBeenCalledOnce();
  const [destination, options] = post.mock.calls[0] ?? [];
  expect(destination).toBe(url + "/api/public/otel/v1/traces");
  expect(new Headers(options?.headers).get("authorization")).toBe(
    "Basic " + Buffer.from(pair).toString("base64"),
  );
  expect(options?.body).toContain(`"traceId":"${String(traceId)}"`);
  expect(options?.body).not.toMatch(/file-|private-/u);
}

describe("configuração privada do Langfuse", () => {
  it.each(["0", "1"])(
    "retoma no banco apontado pelo .env com LOHRA_OPENROUTER_TRACE=%s",
    async (flag) => {
      const local = join(root, "local");
      const original = process.platform === "win32" ? join(local, "lohra") : join(root, ".lohra");
      const state = join(root, "state");
      provision(original);
      provision(state, "LANGFUSE_HOST=private-wrong-base");
      writeFileSync(
        join(original, ".env"),
        `LOHRA_HOME=${state}\nLOHRA_OPENROUTER_TRACE=${flag}\n`,
      );
      const read = vi.spyOn(envFile, "readEnvFile");
      const environment = { HOME: root, LOCALAPPDATA: local, OPENROUTER_API_KEY: "fake" };
      const reply = (finish_reason: string) => ({
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        body: Buffer.from(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason }],
          }),
        ),
      });
      const model = vi
        .spyOn(NativeChatHttpPort.prototype, "post")
        .mockResolvedValueOnce(reply("stop"))
        .mockResolvedValueOnce(reply("length"));
      const flags = ["chat", "--json", "--no-input", "--provider", "openrouter"];
      const output: string[] = [];
      const io = { cwd: root, stdout: (line: string) => output.push(line), stderr: vi.fn() };
      const first = await runCli([...flags, "pergunta anterior"], {
        ...io,
        environment: { ...environment, LOHRA_HOME: state },
      });
      expect(first).toBe(0);
      const { session_id: id } = JSON.parse(output.join("")) as { session_id: string };
      output.length = 0;
      const resumed = await runCli([...flags, "--session", id, "continue"], { ...io, environment });
      expect(resumed).toBe(1);
      expect(JSON.parse(output.join(""))).toMatchObject({
        session_id: id,
        stop_reason: "length",
        session: { api_call_count: 2 },
      });
      expect(model.mock.calls[1]?.[0].body).toContain("pergunta anterior");
      expect(existsSync(join(original, "state.db"))).toBe(false);
      const files = read.mock.calls
        .map(([path]) => path)
        .filter((path) => path.endsWith(".langfuse.env"));
      expect(files).toEqual(flag === "1" ? [join(original, ".langfuse.env")] : []);
      expect(post).toHaveBeenCalledTimes(flag === "1" ? 1 : 0);
    },
  );

  it.each(["padrão", "personalizada", "relativa"])(
    "fixa a base %s do CLI antes do .env e preserva a correlação com perfil",
    async (mode) => {
      const local = join(root, "local");
      const custom = mode !== "padrão";
      if (!custom)
        base = process.platform === "win32" ? join(local, "lohra") : join(root, ".lohra");
      provision(root, "LANGFUSE_HOST=private-cwd");
      provision(join(base, "profiles", "demo"), "LANGFUSE_HOST=private-profile");
      provision(base, valid + "LOHRA_OPENROUTER_TRACE=0\nOPENROUTER_API_KEY=private-other\n");
      writeFileSync(join(base, ".env"), `LOHRA_OPENROUTER_TRACE=1\nLOHRA_HOME=${root}\n`);
      const environment = Object.freeze({
        HOME: root,
        LOCALAPPDATA: local,
        OPENROUTER_API_KEY: "fake",
        ...(custom
          ? { LOHRA_HOME: mode === "relativa" ? relative(process.cwd(), base) : base }
          : {}),
      });
      const output: string[] = [];
      const model = vi.spyOn(NativeChatHttpPort.prototype, "post").mockResolvedValue({
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        body: Buffer.from(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "length" }],
          }),
        ),
      });
      const code = await runCli(
        ["chat", "--json", "--no-input", "--provider", "openrouter", "--profile", "demo", "teste"],
        {
          cwd: root,
          environment,
          stdout: (line) => output.push(line),
          stderr: (line) => output.push(line),
        },
      );
      expect(code).toBe(1);
      expect(output.join("")).toContain("response truncated");
      expect(model).toHaveBeenCalledOnce();
      const request = JSON.parse(model.mock.calls[0]?.[0].body ?? "null") as {
        trace: { trace_id: string };
      };
      checkExport(origin, "file-public:file-secret", request.trace.trace_id);
      expect(JSON.stringify([output, model.mock.calls, warn.mock.calls])).not.toMatch(
        /file-secret|private-other/u,
      );
      expect(process.env.LANGFUSE_SECRET_KEY).not.toBe("file-secret");
    },
  );

  it("segue o caminho padrão da plataforma e mantém o ambiente do runtime intacto", async () => {
    const local = join(root, "local");
    const dir = process.platform === "win32" ? join(local, "lohra") : join(root, ".lohra");
    provision(
      dir,
      `${keys}\nLANGFUSE_BASE_URL=${origin}\nLANGFUSE_HOST=https://cloud.langfuse.com\n`,
    );
    const env = Object.freeze({
      ...(process.platform === "win32" ? { LOCALAPPDATA: local } : { HOME: root }),
      ...enabled,
    });
    const traceId = await turn(env);
    checkExport(origin, "file-public:file-secret", traceId);
    expect(warn).not.toHaveBeenCalled();
  });

  it("expande o til e usa a base fora do perfil também para uma ferramenta MCP", async () => {
    provision(base);
    const traceId = await turn({
      HOME: root,
      LOHRA_HOME: "~/custom",
      LOHRA_PROFILE: "demo",
      ...enabled,
    });
    checkExport(origin, "file-public:file-secret", traceId);
    expect(post.mock.calls[0]?.[1]?.body).toContain("lohra.mcp");
  });

  it("dá prioridade ao conjunto explícito sem tocar no arquivo", async () => {
    provision(base);
    const read = vi.spyOn(envFile, "readEnvFile");
    const traceId = await turn({
      ...enabled,
      LOHRA_HOME: base,
      LANGFUSE_HOST: "https://cloud.langfuse.com",
      LANGFUSE_PUBLIC_KEY: "env-public",
      LANGFUSE_SECRET_KEY: "env-secret",
    });
    checkExport("https://cloud.langfuse.com", "env-public:env-secret", traceId);
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    { LANGFUSE_PUBLIC_KEY: "private-key" },
    { LANGFUSE_SECRET_KEY: "private-secret" },
    { LANGFUSE_HOST: "https://cloud.langfuse.com" },
    { LANGFUSE_BASE_URL: origin },
    { LANGFUSE_SECRET_KEY: "" },
  ])("recusa configuração explícita parcial %j", async (partial) => {
    provision(base);
    const read = vi.spyOn(envFile, "readEnvFile");
    await turn({ ...enabled, LOHRA_HOME: base, ...partial });
    expect(read).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private-|file-/u);
  });

  it("mantém dashboard, filhos, provedores e ambientes sem base explícita isolados", async () => {
    provision(base);
    vi.stubEnv("LOHRA_HOME", base);
    vi.stubEnv("LOHRA_OPENROUTER_TRACE", "1");
    const read = vi.spyOn(envFile, "readEnvFile").mockReturnValue({});
    const environment = { ...enabled, LOHRA_HOME: base };
    for (const options of [{ openRouterTrace: true }, {}]) {
      const dashboard = openRouterTurn("openrouter", "id", options);
      expect(dashboard.trace(1).openRouterTrace).toBeDefined();
      expect(dashboard.langfuse).toBeUndefined();
    }
    expect(openRouterTurn("ollama", "id", { environment }).trace(1)).toEqual({});
    expect(
      openRouterTurn("openrouter", "id", { environment, openRouterTrace: false }).trace(1),
    ).toEqual({});
    expect(
      openRouterTurn("openrouter", "id", { environment: { LOHRA_HOME: base } }).trace(1),
    ).toEqual({});
    await turn(enabled);
    await turn({ ...enabled, LOHRA_HOME: "." });
    expect(read).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it("tolera a ausência sem procurar configurações do perfil ou do cwd", async () => {
    provision(join(base, "profiles", "demo"));
    provision(root);
    const read = vi.spyOn(envFile, "readEnvFile");
    await turn({ ...enabled, LOHRA_HOME: base, LOHRA_PROFILE: "demo" });
    expect(read.mock.calls.map(([path]) => path)).toEqual([join(base, ".langfuse.env")]);
    expect(post).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(["", keys, "OTHER=private-other", `${keys}\nLANGFUSE_HOST=https://private-url.invalid`])(
    "preserva o Broadcast e avisa sem expor o arquivo inválido %j",
    async (text) => {
      provision(base, text);
      await turn({ ...enabled, LOHRA_HOME: base });
      expect(post).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledOnce();
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private-|file-|lohra-private/u);
    },
  );

  it("sanitiza a falha de leitura sem interromper a geração", async () => {
    vi.spyOn(envFile, "readEnvFile").mockImplementation(() => {
      throw Object.assign(new Error("private-read " + base), { code: "EACCES" });
    });
    await turn({ ...enabled, LOHRA_HOME: base });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/langfuse.*read/iu));
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private-");
    expect(post).not.toHaveBeenCalled();
  });
});
