import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  app,
  chat,
  command,
  control,
  failureReceipt,
  file,
  reply,
  run,
  save,
  spec,
  testSpec,
  testsObserved,
} from "./helpers/correcao-com-progresso.js";

describe("regressões da segunda revisão", () => {
  it.each([71, 72])(
    "barra escrita equivalente ou volta a %i antes da reserva",
    async (n) => {
      testSpec();
      const edit = (value: number) => reply(save(`export default ${String(value)};\n`, app));
      const result = await chat([reply(run()), edit(72), edit(n), reply(run())]);
      expect(result).toMatchObject({
        code: 1,
        calls: 3,
        receipt: { attempts: 1, proof: null },
        correction: { reason: "no-progress", used: { effects: 2, proposals: 0 } },
        recovery: { status: "pending" },
      });
      expect(testsObserved()).toBe("71\n");
      expect(readFileSync(file(app), "utf8")).toBe("export default 72;\n");
    },
    30000,
  );
  it("interrompe a sequência quando o próprio teste altera o artefato", async () => {
    testSpec();
    writeFileSync(
      file(control),
      "import n from './calcular.mjs';\nimport {writeFileSync} from 'node:fs';\n" +
        `if(n===71) { console.log('${failureReceipt}'); process.exitCode=1; } else writeFileSync('calcular.mjs','export default 73;\\n');\n`,
    );
    const result = await chat([
      reply(run()),
      reply(save("export default 72;\n", app)),
      reply(run()),
      reply(save("export default 74;\n", app)),
    ]);
    expect(result).toMatchObject({
      code: 1,
      calls: 3,
      error: "CHAT_VERIFY_ARTIFACT_CHANGED",
      receipt: { attempts: 2, proof: null },
      recovery: { status: "pending" },
      correction: { reason: "uncertain-effect", action: "reconcile-effects", used: { effects: 3 } },
    });
    expect(readFileSync(file(app), "utf8")).toBe("export default 73;\n");
  }, 30000);
  it("interrompe a sequência quando uma prova válida perde seu material entre chamadas", async () => {
    testSpec();
    writeFileSync(file(app), "export default 72;\n");
    const result = await chat([
      reply(run()),
      () => {
        writeFileSync(file(app), "export default 73;\n");
        return reply(save("export default 74;\n", app));
      },
    ]);
    expect(result).toMatchObject({
      code: 1,
      calls: 2,
      error: "CHAT_VERIFY_ARTIFACT_CHANGED",
      receipt: { attempts: 1, proof: null },
      recovery: { status: "pending" },
      correction: { reason: "uncertain-effect", action: "reconcile-effects", used: { effects: 1 } },
    });
    expect(readFileSync(file(app), "utf8")).toBe("export default 73;\n");
  }, 30000);
  it("uma exceção de entrada antes do teste mantém a pendência e não abre correção", async () => {
    testSpec();
    writeFileSync(file(control), "import fs from 'node:fs'; fs.readFileSync('ausente.json');");
    const result = await chat([
      reply(run()),
      reply(save("export default 72;\n", app)),
      reply(run()),
    ]);
    expect(result).toMatchObject({
      code: 1,
      calls: 1,
      receipt: { attempts: 1, proof: null },
      recovery: { status: "pending" },
      correction: { reason: "uncertain-effect", action: "reconcile-effects", used: { effects: 1 } },
    });
    expect(readFileSync(file(app), "utf8")).toBe("export default 71;\n");
  }, 30000);
});

describe("origem do recibo funcional", () => {
  it.each([
    ["apenas código de término", "", "", true],
    ["texto de stderr", "", failureReceipt, true],
    ["recibo e stderr", failureReceipt, "erro posterior", true],
    ["stdout ambíguo", failureReceipt + "\n" + failureReceipt, "", true],
    ["sem opção no contrato", failureReceipt, "", undefined],
  ] as const)(
    "mantém a pendência quando há %s",
    async (_name, stdout, stderr, functional_failure) => {
      testSpec(command, { functional_failure });
      writeFileSync(
        file(control),
        `process.stdout.write(${JSON.stringify(stdout)});
process.stderr.write(${JSON.stringify(stderr)});
process.exitCode = 1;`,
      );
      const result = await chat([reply(run()), reply(save("export default 72;\n", app))]);
      expect(result).toMatchObject({
        code: 1,
        calls: 1,
        receipt: { attempts: 1, proof: null },
        recovery: { status: "pending" },
        correction: { reason: "uncertain-effect", used: { effects: 1 } },
      });
      expect(readFileSync(file(app), "utf8")).toBe("export default 71;\n");
    },
    30000,
  );

  it("não aceita recibo no texto do modelo nem de um comando diferente", async () => {
    testSpec();
    const claimed = reply();
    for (const choice of claimed.choices) choice.message.content = failureReceipt;
    expect(await chat([claimed])).toMatchObject({
      code: 1,
      calls: 1,
      error: "CHAT_VERIFY_MISSING_COMMAND",
      receipt: { attempts: 0 },
      correction: { reason: "missing-test" },
    });
    writeFileSync(file("outro.mjs"), `console.log('${failureReceipt}'); process.exitCode=1;`);
    expect(
      await chat([reply(run("node outro.mjs")), reply(save("export default 72;\n", app))]),
    ).toMatchObject({
      code: 1,
      calls: 1,
      error: "CHAT_VERIFY_MISSING_COMMAND",
      receipt: { attempts: 0 },
      recovery: { status: "pending" },
      correction: { reason: "uncertain-effect" },
    });
    expect(readFileSync(file(app), "utf8")).toBe("export default 71;\n");
  }, 30000);

  it("recusa valor diferente de true no contrato", async () => {
    testSpec();
    spec({ command, controls: [control], artifacts: [app], functional_failure: false });
    expect(await chat([reply(run())])).toMatchObject({
      code: 1,
      calls: 0,
      error: "CHAT_VERIFY_INVALID_CONTRACT",
    });
  }, 30000);
});

it("executa o exemplo literal do guia e corrige de 71 para 72", async () => {
  const guide = readFileSync(new URL("../docs/aceite-comando.md", import.meta.url), "utf8");
  const section = guide.split("## Autorizar correção após falha funcional")[1];
  const documentedReceipt = section?.match(/^```text\n([^\n]+)\n```$/mu)?.[1];
  expect(documentedReceipt).toBe(failureReceipt);
  testSpec(command, {}, documentedReceipt);
  const result = await chat([
    reply(run()),
    reply(save("export default 72;\n", app)),
    reply(run()),
    reply(),
  ]);
  expect(result).toMatchObject({
    code: 0,
    error: null,
    calls: 4,
    receipt: { attempts: 2, proof: "terminal" },
  });
  expect(testsObserved()).toBe("71\n72\n");
}, 30000);

describe("lotes equivalentes na correção de comando", () => {
  it("recusa duas cópias com sintaxe inválida antes de admitir o teste isolado", async () => {
    testSpec(command, { effect_limit: 1 });
    writeFileSync(file(app), "export default 72;\n");
    const bad = run("node 'verificar.mjs");
    const result = await chat([reply(bad, bad), reply(run()), reply()]);
    expect(result).toMatchObject({
      code: 0,
      error: null,
      calls: 3,
      receipt: { attempts: 1, proof: "terminal" },
      delivery_signals: { tool_errors: 2, terminal_nonzero: 0 },
    });
    expect(testsObserved()).toBe("72\n");
  }, 30000);

  it("preserva um comando legítimo de texto parecido no próprio lote", async () => {
    testSpec();
    writeFileSync(file(app), "export default 72;\n");
    const bad = run("node 'verificar.mjs");
    const other = run("node 'verificar.mjs'");
    const result = await chat([reply(bad, other, bad, other), reply(run()), reply()]);
    expect(result).toMatchObject({
      code: 0,
      error: null,
      calls: 3,
      receipt: { attempts: 1, proof: "terminal" },
      delivery_signals: { tool_errors: 2, terminal_nonzero: 0 },
    });
    expect(testsObserved()).toBe("72\n72\n72\n");
  }, 30000);

  it("para na repetição do lote recusado após um teste falho", async () => {
    testSpec();
    const edit = save("export default 72;\n", app);
    const refused = reply(edit, edit);
    const rewritten = {
      ...edit,
      function: {
        ...edit.function,
        arguments: '{ "content": "export default 72;\\n", "path": "calcular.mjs" }',
      },
    };
    const result = await chat(
      [reply(run()), refused, reply(rewritten, rewritten), reply(edit), reply(run()), reply()],
      { args: ["--max-iterations", "5"] },
    );
    expect(result).toMatchObject({
      code: 1,
      calls: 3,
      api_calls: 3,
      receipt: { attempts: 1, proof: null },
      correction: { reason: "no-progress", used: { effects: 1, proposals: 0 } },
      recovery: { status: "pending" },
    });
    expect(testsObserved()).toBe("71\n");
    expect(readFileSync(file(app), "utf8")).toBe("export default 71;\n");
  }, 30000);

  it("mantém apenas a primeira recusa e aceita a escrita posterior isolada", async () => {
    testSpec(command, { effect_limit: 3 });
    const edit = save("export default 72;\n", app);
    const result = await chat([
      reply(run()),
      reply(edit, edit),
      reply(edit),
      reply(run()),
      reply(),
    ]);
    expect(result).toMatchObject({
      code: 0,
      calls: 5,
      receipt: { attempts: 2, proof: "terminal" },
      correction: { reason: "verified", used: { effects: 3, proposals: 0 } },
      delivery_signals: { tool_errors: 2, terminal_nonzero: 1 },
    });
    expect(testsObserved()).toBe("71\n72\n");
  }, 30000);

  it("considera material conferido que mudou entre as recusas", async () => {
    testSpec(command, { effect_limit: 2 });
    const edit = save("export default 72;\n", app);
    const refused = reply(edit, edit);
    const result = await chat([
      reply(run()),
      refused,
      () => {
        writeFileSync(file(app), "export default 72;\n");
        return refused;
      },
      reply(run()),
      reply(),
    ]);
    expect(result).toMatchObject({
      code: 0,
      calls: 5,
      receipt: { attempts: 2, proof: "terminal" },
      correction: { reason: "verified", used: { effects: 2, proposals: 0 } },
    });
    expect(testsObserved()).toBe("71\n72\n");
  }, 30000);
});

it.each([
  ["artefato ausente no primeiro lote", 2, false],
  ["artefato substituído por diretório no primeiro lote", 2, true],
  ["artefato ausente após a primeira recusa", 3, false],
] as const)(
  "encerra a correção após falha funcional com %s",
  async (_case, calls, directory) => {
    testSpec();
    const edit = save("export default 72;\n", app);
    const refused = reply(edit, edit);
    const loseArtifact = () => {
      renameSync(file(app), file("original.mjs"));
      if (directory) mkdirSync(file(app));
      return refused;
    };
    const attempts =
      calls === 2
        ? [loseArtifact, refused, refused, refused]
        : [refused, loseArtifact, refused, refused];
    const result = await chat([reply(run()), ...attempts], { args: ["--max-iterations", "5"] });
    expect(result).toMatchObject({
      code: 1,
      calls,
      api_calls: calls,
      error: "CHAT_VERIFY_ARTIFACT_UNAVAILABLE",
      receipt: { attempts: 1, proof: null },
      recovery: { status: "pending" },
      correction: {
        reason: "uncertain-effect",
        action: "reconcile-effects",
        used: { effects: 1, proposals: 0 },
      },
      delivery_signals: { terminal_nonzero: 1, tool_errors: (calls - 2) * 2 },
    });
    expect(testsObserved()).toBe("71\n");
    expect(readFileSync(file("original.mjs"), "utf8")).toBe("export default 71;\n");
    const resume = () =>
      chat([reply(edit), reply(run())], {
        args: ["--session", result.session_id],
        prompt: "continue",
      });
    if (directory) {
      expect(statSync(file(app)).isDirectory()).toBe(true);
      expect(await resume()).toMatchObject({ code: 1, calls: 0 });
      expect(statSync(file(app)).isDirectory()).toBe(true);
      // Depois que o operador libera o caminho, a pendência original ainda bloqueia.
      renameSync(file(app), file("diretorio"));
    }
    expect(existsSync(file(app))).toBe(false);
    expect(await resume()).toMatchObject({ code: 1, calls: 0, recovery: result.recovery });
    expect(testsObserved()).toBe("71\n");
    expect(existsSync(file(app))).toBe(false);
  },
  30000,
);
