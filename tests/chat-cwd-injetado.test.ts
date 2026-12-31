import { execFile } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { expect, it } from "vitest";

// Run both calls in one host whose real cwd is A, without moving the Vitest worker.
const host = `
  import { join } from "node:path";
  import { runCli } from ${JSON.stringify(new URL("../src/cli.ts", import.meta.url).href)};
  const [root, base, ...projects] = process.argv.slice(1);
  const original = process.cwd();
  process.chdir = () => { throw new Error("unexpected chdir"); };
  const results = await Promise.all(projects.map(async project => {
    let out = "", err = "";
    const code = await runCli(["chat", "--no-input", "--json", "--provider", "ollama", "--model", "local", "teste"], {
      cwd: project === "L" ? root + "/link/.." : project === "R" ? "../R" : join(root, project),
      environment: {
        HOME: root,
        LOHRA_HOME: join(root, "home-" + project),
        LOHRA_PROVIDER_BASE_URL: base + "/" + project + "/v1",
        LOHRA_OLLAMA_CONNECT_URL: base + "/api/tags",
      },
      stdout: line => out += line,
      stderr: line => err += line,
    });
    if (code !== 0 || process.cwd() !== original) return { completed: false, err };
    return JSON.parse(out);
  }));
  console.log(JSON.stringify(results));
`;

it.each([
  { projects: ["B", "C"] },
  { projects: ["A"] },
  { projects: ["R"] },
  { projects: ["file"] },
  ...(process.platform === "win32" ? [] : [{ projects: ["L"] }]),
])(
  "resolves chat files per invocation from A: $projects (#1157)",
  async ({ projects }) => {
    const root = mkdtempSync(join(tmpdir(), "lohra-cwd-"));
    const seen = new Set<string>();
    const server = createServer((request, response) => {
      request.resume();
      response.setHeader("content-type", "application/json");
      if (request.method !== "POST") return void response.end('{"models":[]}');
      const project = projects.find((name) => request.url?.startsWith(`/${name}/`));
      if (!project) return void response.writeHead(400).end();
      const done = seen.has(project);
      seen.add(project);
      const call = (id: string, name: string, args: Record<string, string>) => ({
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      });
      const outside =
        project === "L" ? "other/../input" : project === "A" ? "../B/input" : "../A/input";
      const tool_calls = [
        call("read", "read_file", { path: "input" }),
        call("outside", "read_file", { path: outside }),
        call("write", "write_file", { path: "sub/output", content: project }),
        call("absolute", "write_file", {
          path: join(root, `absolute-${project}`),
          content: project,
        }),
      ];
      response.end(
        JSON.stringify({
          choices: [
            {
              message: done
                ? { role: "assistant", content: "ok" }
                : { role: "assistant", content: null, tool_calls },
              finish_reason: done ? "stop" : "tool_calls",
            },
          ],
        }),
      );
    });
    try {
      for (const name of new Set(["A", "B", ...projects])) {
        if (name === "file") {
          writeFileSync(join(root, name), "invalid cwd");
          continue;
        }
        mkdirSync(join(root, name));
        writeFileSync(join(root, name, "package.json"), "{}");
        writeFileSync(join(root, name, "input"), name);
      }
      if (projects.includes("L")) {
        // The kernel follows link -> L/child before traversing .. to L.
        mkdirSync(join(root, "L/child"));
        symlinkSync(join(root, "L/child"), join(root, "link"));
        mkdirSync(join(root, "A/child"));
        symlinkSync(join(root, "A/child"), join(root, "L/other"));
      }
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing port");
      const a = join(root, "A");
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          "--import",
          import.meta.resolve("tsx"),
          "--input-type=module",
          "-e",
          host,
          root,
          `http://127.0.0.1:${String(address.port)}`,
          ...projects,
        ],
        {
          cwd: a,
          env: {
            HOME: root,
            ...(process.platform === "win32"
              ? { USERPROFILE: root, SystemRoot: process.env.SystemRoot }
              : {}),
            TMPDIR: tmpdir(),
            NODE_ENV: "test",
            PATH: process.env.PATH,
          },
        },
      );
      const results = JSON.parse(stdout) as {
        completed: boolean;
        tool_calls: { result: string }[];
      }[];
      if (projects.includes("file")) {
        expect(results).toMatchObject([{ completed: false }]);
        expect(seen.size).toBe(0);
        expect(existsSync(join(root, "absolute-file"))).toBe(false);
        return;
      }
      expect(results.map(({ completed }) => completed)).toEqual(projects.map(() => true));
      expect(existsSync(join(root, "sub"))).toBe(false);
      expect(existsSync(join(a, "sub"))).toBe(projects.includes("A"));
      for (const [i, name] of projects.entries()) {
        const result = results[i];
        expect(result?.completed).toBe(true);
        expect(result?.tool_calls.map(({ result }) => JSON.parse(result) as unknown)).toMatchObject(
          [
            { ok: true, data: name, path: "input" },
            { ok: true, data: name === "A" ? "B" : "A", untrusted: true },
            { ok: true, path: "sub/output" },
            { ok: true, path: join(root, `absolute-${name}`) },
          ],
        );
        expect(result?.tool_calls[0]?.result).not.toContain("untrusted");
        expect(readFileSync(join(root, name, "sub/output"), "utf8")).toBe(name);
        expect(readFileSync(join(root, `absolute-${name}`), "utf8")).toBe(name);
      }
    } finally {
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
  15000,
);
