import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { bindChildSession } from "../src/orchestration/child-session.js";
import { OrchestrationCore } from "../src/orchestration/core.js";
import { openStateDatabase } from "../src/state/index.js";
import { readFileTool, writeFileTool } from "../src/tools/filesystem.js";
import { distinctDestinations } from "../src/workflow/delivery-write.js";
import { OrchestrationChildRuntime } from "../src/workflow/orchestration-runtime.js";
import { productionOwnershipStore } from "../src/workflow/ownership-store.js";
import { WorkflowService } from "../src/workflow/service.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()?.();
});

// Gabarito independente no próprio volume. Nunca use a transformação de
// caixa do JS para decidir se as duas grafias têm uma entrada em comum.
function sameEntry(folder: string, a: string, b: string): boolean {
  const original = join(folder, a);
  writeFileSync(original, "gabarito", { flag: "wx" });
  const first = lstatSync(original, { bigint: true });
  const other = lstatSync(join(folder, b), { bigint: true, throwIfNoEntry: false });
  return first.dev === other?.dev && first.ino === other.ino;
}

function fixture() {
  const root = mkdtempSync(join(process.cwd(), ".test-destinos-"));
  const out = join(root, "saida");
  const oracle = join(root, "gabarito");
  mkdirSync(out);
  mkdirSync(oracle);
  const connection = openStateDatabase(join(root, "state.db"));
  cleanup.push(() => {
    connection.close();
    rmSync(root, { force: true, recursive: true });
  });
  const calls = { spawns: 0, writes: 0, reads: 0 };
  const listing = () => readdirSync(out, { recursive: true }).sort();
  async function run(a: string, b: string, onlyFiles = false) {
    const paths = [a, b].map((name) => join(basename(root), "saida", name));
    const children = paths.map((path, i) => ({
      node: i === 0 ? "a" : "b",
      path,
      required: true,
      verify: "text",
    }));
    const nodes = children.map(({ node }) => ({ id: node, type: "agent", prompt: node }));
    const policy = (onlyFiles ? [join(out, a), join(out, b)] : [out]).map((path) => ({
      path,
      mode: "rw",
    }));
    writeFileSync(join(root, "workflow_policy.json"), JSON.stringify({ fs_allow: policy }));
    const core = new OrchestrationCore({
      maxParallel: 2,
      maxSubsessions: 2,
      idSource: () => "filho-" + String(++calls.spawns),
      buildSubagentPrompt: () => "teste",
      runChild: async (subId, config) => {
        if (!config.wrapDispatch) throw new Error("faltou sandbox");
        const dispatch = config.wrapDispatch((_name, values) => {
          calls.writes++;
          return Promise.resolve(writeFileTool(values));
        }, subId);
        const path = children.find(({ node }) => node === config.prompt)?.path;
        await dispatch("write_file", { path, content: config.prompt });
        return {
          status: "complete",
          output: "ok",
          tokensIn: 0,
          tokensOut: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          provider: "local",
          model: "teste",
          errorKind: null,
          retryAfter: null,
        };
      },
    });
    const runtime = new OrchestrationChildRuntime(
      bindChildSession(core, "pai"),
      (_name, values) => {
        calls.reads++;
        return Promise.resolve(readFileTool(values));
      },
    );
    const store = productionOwnershipStore(connection.database);
    const service = new WorkflowService({ runtime, store, homeRoot: root });
    return service.runAndWait({ meta: { name: "volume", contracts: { children } }, nodes }, {});
  }
  return { out, oracle, calls, listing, run };
}

describe("grafias dos destinos no volume da entrega (#1279)", () => {
  const pairs = [
    ["ß", "ẞ"],
    ["\u0390", "\u03aa\u0301"],
    ["ß", "ss"],
    ["ı", "i"],
    ["ç", "c"],
  ] as const;
  for (const pair of pairs) {
    for (const [a, b] of [pair, [pair[1], pair[0]] as const]) {
      it.each(["ausente", "existente", "ancestral", "ancestral existente", "prefixo"] as const)(
        a + " e " + b + " com %s",
        async (form) => {
          const h = fixture();
          const alias = sameEntry(h.oracle, a, b);
          const dir = form.startsWith("ancestral");
          const left = dir ? join(a, "dados") : a;
          const right = dir || form === "prefixo" ? join(b, "dados") : b;
          if (form === "existente") writeFileSync(join(h.out, left), "preservar");
          if (form === "ancestral existente") mkdirSync(join(h.out, a));
          const before = h.listing();
          const result = await h.run(left, right);
          if (alias) {
            expect(h.calls).toEqual({ spawns: 0, writes: 0, reads: 0 });
            expect(h.listing()).toEqual(before);
            if (form === "existente")
              expect(readFileSync(join(h.out, left), "utf8")).toBe("preservar");
            expect(result).toMatchObject({ status: "failed", delivery_status: "failed" });
          } else {
            expect(result).toMatchObject({ status: "complete", delivery_status: "validated" });
            expect(h.calls).toEqual({ spawns: 2, writes: 2, reads: 2 });
            expect(readFileSync(join(h.out, left), "utf8")).toBe("a");
            expect(readFileSync(join(h.out, right), "utf8")).toBe("b");
            expect(h.listing()).toHaveLength(dir ? 4 : form === "prefixo" ? 3 : 2);
          }
          if ("faults" in result)
            expect(JSON.stringify(result.faults)).not.toContain("test-destinos");
        },
      );
    }
  }

  it("recusa também o prefixo declarado por último", async () => {
    const h = fixture();
    const alias = sameEntry(h.oracle, "ß", "ẞ");
    const result = await h.run("ß/dados", "ẞ");
    expect(h.calls.spawns).toBe(alias ? 0 : 2);
    expect(result).toMatchObject({ delivery_status: alias ? "failed" : "validated" });
    expect(h.listing()).toHaveLength(alias ? 0 : 3);
  });

  it("admite arquivos distintos em diretórios de grafia equivalente", async () => {
    const h = fixture();
    const alias = sameEntry(h.oracle, "ß", "ẞ");
    const result = await h.run("ß/primeiro", "ẞ/segundo");
    expect(result).toMatchObject({ delivery_status: "validated" });
    expect(h.listing()).toHaveLength(alias ? 3 : 4);
  });

  it("não cria uma sonda com autorização restrita aos arquivos finais", async () => {
    const h = fixture();
    const before = lstatSync(h.out, { bigint: true }).ctimeNs;
    const result = await h.run("ç", "c", true);
    expect(result).toMatchObject({ delivery_status: "failed" });
    expect(h.calls).toEqual({ spawns: 0, writes: 0, reads: 0 });
    expect(h.listing()).toEqual([]);
    expect(lstatSync(h.out, { bigint: true }).ctimeNs).toBe(before);
  });

  it.each(["recusa", "exceção"] as const)(
    "remove os diretórios privados quando a permissão termina por %s",
    (mode) => {
      const h = fixture();
      const dir = relative(process.cwd(), h.out);
      const paths = [join(dir, "nova", "ç"), join(dir, "nova", "c")];
      const seen: string[] = [];
      const inspect = () =>
        distinctDestinations(paths, (path) => {
          seen.push(path);
          if (seen.length === 1) {
            expect(dirname(path)).toBe(dir);
            expect(path).toMatch(/\.noindex$/u);
            return true;
          }
          const folder = dirname(path);
          expect(folder).toBe(seen[0]);
          expect(lstatSync(folder).mode & 0o777).toBe(0o700);
          if (seen.length === 2) return true;
          expect(readdirSync(folder)).toHaveLength(1);
          if (mode === "exceção") throw new Error("simulado");
          return false;
        });
      if (mode === "exceção") expect(inspect).toThrow("simulado");
      else expect(inspect()).toBe(false);
      expect(seen).toHaveLength(3);
      expect(h.listing()).toEqual([]);
    },
  );

  it("não precisa de sonda quando os dois arquivos autorizados já existem", async () => {
    const h = fixture();
    writeFileSync(join(h.out, "ı"), "um");
    writeFileSync(join(h.out, "i"), "dois");
    const result = await h.run("ı", "i", true);
    expect(result).toMatchObject({ delivery_status: "validated" });
    expect(h.calls.spawns).toBe(2);
    expect(h.listing()).toHaveLength(2);
  });
});
