import { fork } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

const worker = join(import.meta.dirname, "fixtures/aceite-dos-filhos/pai.mjs");
const loader = createRequire(import.meta.url).resolve("tsx");
const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()?.();
});
type Row = Record<string, unknown>;
type Snapshot = {
  child_receipts?: Row[];
  child_recovery?: { entries: Row[] };
};
function lab(mode = "normal") {
  const root = mkdtempSync(join(tmpdir(), "aceite-filhos-"));
  cleanup.push(() => {
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(
    join(root, "workflow_policy.json"),
    JSON.stringify({ fs_allow: [{ path: root, mode: "rw" }] }),
  );
  const db = join(root, "state.db");
  function snapshot() {
    const reader = new Database(db, { readonly: true, fileMustExist: true });
    try {
      const row = reader.prepare("SELECT * FROM workflow_run_state").get() as Row;
      const cells = reader
        .prepare("SELECT node_id FROM workflow_node_cache WHERE status='complete' ORDER BY node_id")
        .pluck()
        .all();
      const spend = reader
        .prepare(
          "SELECT tokens_in,tokens_out,cache_read_tokens,cache_write_tokens,reasoning_tokens FROM workflow_run_spend",
        )
        .get();
      const payload = JSON.parse(String(row.pause_payload_json)) as Snapshot | null;
      return { run: String(row.run_id), status: row.status, cells, spend, row, ...payload };
    } finally {
      reader.close();
    }
  }
  function launch(
    phase: string,
    run = "-",
    offset = 901,
    block?: (resume: () => void) => Promise<void> | void,
  ) {
    return new Promise<Row>((resolve, reject) => {
      const parent = fork(worker, [phase, mode, run, String(run === "-" ? 0 : offset)], {
        cwd: root,
        execArgv: ["--import", loader],
        env: { PATH: process.env.PATH, HOME: root, LOHRA_HOME: root },
        silent: true,
        timeout: 18000,
      });
      const kill = () => {
        if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL");
      };
      cleanup.push(kill);
      let result: Row | undefined;
      let killed = false;
      let errors = "";
      parent.stderr?.on("data", (chunk: Buffer) => {
        errors += chunk.toString();
      });
      parent.on("error", reject);
      parent.on("message", (msg: Row | string) => {
        if (msg === "barrier") {
          if (!block) {
            killed = true;
            kill();
            return;
          }
          void Promise.resolve()
            .then(() => block(() => parent.send("resume")))
            .catch((e: unknown) => {
              kill();
              reject(e instanceof Error ? e : new Error(String(e)));
            });
        } else if (typeof msg === "object") result = msg;
      });
      parent.on("exit", (code, signal) => {
        if (killed && signal === "SIGKILL") resolve({ killed: true });
        else if (result && code === 0) resolve(result);
        else
          reject(
            new Error(
              "processo descartável sem resultado " +
                String(code) +
                " " +
                String(signal) +
                " " +
                errors,
            ),
          );
      });
    });
  }
  const actions = (kind: string) =>
    readFileSync(join(root, "efeitos"), "utf8")
      .split("\n")
      .filter((line) => line.startsWith(kind + " "))
      .map((line) => line.slice(kind.length + 1));
  const file = join(root, "a.json");
  const versions = () =>
    ["a", "b"].map((node) => {
      const stat = statSync(join(root, node + ".json"), { bigint: true });
      return [stat.ino, stat.mtimeNs];
    });
  return { root, launch, snapshot, actions, file, versions };
}

const paid = {
  tokens_in: 44,
  tokens_out: 16,
  cache_read_tokens: 8,
  cache_write_tokens: 6,
  reasoning_tokens: 4,
};
const collected = { phase: "collected", cost: "measured" };
const confirmed = { phase: "confirmed", cost: "measured" };

describe("aceite local entre processos, sem monitor (#1280)", () => {
  it.each(["normal", "invertido"])(
    "preserva o efeito incerto nas duas retomadas (%s)",
    async (mode) => {
      const h = lab(mode);
      const order = mode === "normal" ? ["a", "b"] : ["b", "a"];
      expect(await h.launch("effect")).toEqual({ killed: true });
      const before = h.snapshot();
      const versions = h.versions();
      expect(h.actions("collect")).toEqual(order.slice(0, 1));
      expect(before.status).toBe("running");
      expect(await h.launch("early", before.run, 899)).toHaveProperty("error");
      const resumed = await h.launch("resume", before.run);
      expect(h.actions("spawn")).toEqual(order);
      expect(h.actions("child")).toEqual(order);
      expect(h.actions("write")).toEqual(order);
      expect(h.versions()).toEqual(versions);
      expect(before.spend).toEqual({
        tokens_in: 22,
        tokens_out: 8,
        cache_read_tokens: 4,
        cache_write_tokens: 3,
        reasoning_tokens: 2,
      });
      expect(before.child_recovery?.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ node: order[0], ...collected }),
          expect.objectContaining({ node: order[1], phase: "started", cost: "unknown" }),
        ]),
      );
      expect(resumed).toMatchObject({ delivery_status: "failed" });
      expect(resumed.child_recovery).toMatchObject({
        entries: expect.arrayContaining([
          expect.objectContaining({ node: order[1], phase: "uncertain", cost: "unknown" }),
        ]) as unknown,
      });
      expect(await h.launch("resume", before.run)).toMatchObject({ delivery_status: "failed" });
      expect(h.actions("spawn")).toEqual(order);
      expect(h.snapshot().spend).toEqual(before.spend);
    },
    25000,
  );

  it.each(["normal", "invertido", "incerto"])(
    "comprova o commit antes da coleta e relê após SIGKILL (%s)",
    async (mode) => {
      const h = lab(mode);
      const order = mode === "invertido" ? ["b", "a"] : ["a", "b"];
      expect(await h.launch("confirm")).toEqual({ killed: true });
      const before = h.snapshot();
      const versions = h.versions();
      expect(h.actions("collect")).toEqual(order.slice(0, 1));
      expect(before.status).toBe("running");
      expect(before.cells).toEqual(["a", "b"]);
      expect(before.spend).toEqual(paid);
      expect(before.child_recovery?.entries).toMatchObject([
        {
          node: "a",
          ...(mode === "invertido" ? confirmed : collected),
          cost: mode === "incerto" ? "unknown" : "measured",
        },
        { node: "b", ...(mode === "invertido" ? collected : confirmed) },
      ]);
      expect(before.child_receipts).toMatchObject(
        ["a", "b"].map((node) => ({
          node,
          status: "missing",
          physical: expect.any(String) as unknown,
          response: expect.any(String) as unknown,
        })),
      );
      expect(JSON.stringify([before.child_recovery, before.child_receipts])).not.toMatch(
        /privad|json|grupos|norte/u,
      );
      expect(await h.launch("early", before.run, 899)).toHaveProperty("error");
      const view = await h.launch("resume", before.run);
      expect(view).toMatchObject({
        status: "complete",
        delivery_status: "validated",
        usage_uncertain_leaves: mode === "incerto" ? 1 : 0,
        child_receipts: [
          { node: "a", status: "validated", cost: "reused" },
          { node: "b", status: "validated", cost: "reused" },
        ],
      });
      expect(h.snapshot().child_recovery?.entries[0]).toMatchObject({
        phase: "collected",
        cost: mode === "incerto" ? "unknown" : "measured",
      });
      expect(h.actions("spawn")).toEqual(order);
      expect(h.actions("write")).toEqual(order);
      expect(h.actions("read").sort()).toEqual(["a", "b"]);
      expect(h.versions()).toEqual(versions);
      expect(h.snapshot().spend).toEqual(paid);
    },
    25000,
  );

  it("disputa uma retomada e mata o vencedor durante a releitura", async () => {
    const h = lab();
    await h.launch("confirm");
    const { run } = h.snapshot();
    let other: Row | undefined;
    await h.launch("read", run, 901, async (resume) => {
      other = await h.launch("resume", run, 902);
      resume();
    });
    expect(other).toHaveProperty("error");
    await h.launch("read", run, 903);
    expect(await h.launch("resume", run, 1804)).toMatchObject({ delivery_status: "validated" });
    expect(h.actions("write")).toEqual(["a", "b"]);
    expect(h.snapshot().spend).toEqual(paid);
  }, 30000);

  it.each(["normal", "opcional"])(
    "registra falha de reteste sem edição e respeita a obrigação (%s)",
    async (mode) => {
      const h = lab(mode);
      await h.launch("confirm");
      const versions = h.versions();
      const { run } = h.snapshot();
      const view = await h.launch("retry", run);
      expect(view).toMatchObject({
        delivery_status: mode === "opcional" ? "validated" : "failed",
        child_receipts: [
          { node: "a", status: "validated" },
          { node: "b", status: "failed" },
        ],
      });
      expect(h.versions()).toEqual(versions);
      expect(h.actions("write")).toEqual(["a", "b"]);
      expect(h.snapshot().spend).toEqual(paid);
    },
    20000,
  );

  it("não atribui a uma cópia de bytes iguais a confirmação do destino original", async () => {
    const h = lab();
    await h.launch("confirm");
    writeFileSync(h.file + ".novo", readFileSync(h.file));
    renameSync(h.file + ".novo", h.file);
    const { run } = h.snapshot();
    expect(await h.launch("resume", run)).toMatchObject({ delivery_status: "failed" });
    expect(h.actions("spawn")).toEqual(["a", "b"]);
  }, 20000);

  it("mantém o cancelamento mesmo se havia confirmação antes da queda", async () => {
    const h = lab();
    await h.launch("confirm");
    const { run } = h.snapshot();
    expect(await h.launch("cancel", run)).toMatchObject({ status: "cancelled" });
    const view = await h.launch("resume", run);
    expect(view.delivery_status).not.toBe("validated");
    expect(h.actions("spawn")).toEqual(["a", "b"]);
    expect(h.snapshot().spend).toEqual(paid);
  }, 20000);

  it("uma segunda coleta não cobra o resultado novamente", async () => {
    const h = lab();
    expect(await h.launch("duplicate")).toMatchObject({ delivery_status: "validated" });
    expect(h.snapshot().spend).toEqual(paid);
    expect(h.actions("write")).toEqual(["a", "b"]);
    expect(h.snapshot().child_recovery?.entries).toMatchObject([collected, collected]);
  }, 20000);

  it.each([
    "DELETE FROM workflow_node_cache WHERE node_id='b'",
    "UPDATE workflow_node_cache SET output_json='{}' WHERE node_id='b'",
    "UPDATE workflow_node_cache SET status='partial' WHERE node_id='b'",
    "UPDATE workflow_node_cache SET node_id='a' WHERE node_id='b'",

    "UPDATE workflow_node_cost SET tokens_out=0",
  ])(
    "não repete nem aceita uma confirmação sem a célula íntegra (%s)",
    async (sql) => {
      const h = lab();
      await h.launch("confirm");
      const { run } = h.snapshot();
      const db = new Database(join(h.root, "state.db"));
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
      expect(await h.launch("resume", run)).toMatchObject({
        delivery_status: "failed",
        tokens_spent_total: 60,
        tokens_in: 0,
        tokens_out: 0,
      });
      expect(h.actions("spawn")).toEqual(["a", "b"]);
      expect(h.snapshot().spend).toEqual(paid);
    },
    20000,
  );

  it.each(["workflow_node_cost", "workflow_run_spend"])(
    "preserva a medição da confirmação sem %s",
    async (table) => {
      const h = lab();
      await h.launch("confirm");
      const { run } = h.snapshot();
      const db = new Database(join(h.root, "state.db"));
      try {
        db.exec("DELETE FROM " + table);
      } finally {
        db.close();
      }
      expect(await h.launch("resume", run)).toMatchObject({
        delivery_status: "validated",
        ...paid,
      });
      expect(h.actions("spawn")).toEqual(["a", "b"]);
      expect(h.snapshot().spend).toEqual(paid);
    },
    20000,
  );

  it("não gasta outra vez o orçamento de uma confirmação com ambos os custos removidos", async () => {
    const h = lab();
    await h.launch("first");
    const { run } = h.snapshot();
    const db = new Database(join(h.root, "state.db"));
    try {
      db.exec("DELETE FROM workflow_node_cost;DELETE FROM workflow_run_spend");
    } finally {
      db.close();
    }
    expect(await h.launch("status", run)).toMatchObject({
      view: { tokens_spent_total: 30 },
      list: [{ tokens_spent: 30 }],
    });
    expect(await h.launch("budget", run)).toHaveProperty("error");
    expect(h.actions("spawn")).toEqual(["a"]);
    expect(await h.launch("resume", run)).toMatchObject({ delivery_status: "validated", ...paid });
    expect(h.snapshot().spend).toEqual(paid);
  }, 20000);

  it("a falha entre célula e débito aborta a confirmação e os despachos seguintes", async () => {
    const h = lab();
    expect(await h.launch("abort")).toMatchObject({ delivery_status: "failed" });
    const before = h.snapshot();
    expect(before.cells).toEqual([]);
    expect(h.actions("write")).toEqual(["a"]);
    expect(before.child_recovery?.entries).toMatchObject([
      { phase: "uncertain", cost: "unknown" },
      { phase: "pending" },
    ]);
    expect(await h.launch("resume", before.run)).toMatchObject({ delivery_status: "failed" });
    expect(h.actions("spawn")).toEqual(["a"]);
  }, 20000);

  it("não trata uma retomada sem registro do pai como estreia", async () => {
    const h = lab();
    await h.launch("effect");
    const { run } = h.snapshot();
    const db = new Database(join(h.root, "state.db"));
    try {
      db.exec("DELETE FROM workflow_run_state");
    } finally {
      db.close();
    }
    expect(await h.launch("explicit", run)).toHaveProperty("error");
    expect(h.actions("spawn")).toEqual(["a", "b"]);
    expect(h.actions("write")).toEqual(["a", "b"]);
  }, 20000);

  it("não atribui ao novo irmão o identificador de um filho já confirmado", async () => {
    const h = lab("mesmo-id");
    await h.launch("first");
    const { run } = h.snapshot();
    expect(await h.launch("resume", run)).toMatchObject({ delivery_status: "failed" });
    expect(h.actions("write")).toEqual(["a"]);
  }, 20000);

  it("impede escrita tardia pelo dono anterior depois que o sucessor reassume", async () => {
    const h = lab();
    let successor: Row | undefined;
    const stopped = await h.launch("stale", "-", 0, async (resume) => {
      successor = await h.launch("resume", h.snapshot().run, 901);
      resume();
    });
    expect(stopped).toHaveProperty("error");
    expect(successor).toMatchObject({ delivery_status: "failed" });
    expect(h.actions("write")).toEqual(["a"]);
    expect(h.snapshot().spend).toEqual({
      tokens_in: 22,
      tokens_out: 8,
      cache_read_tokens: 4,
      cache_write_tokens: 3,
      reasoning_tokens: 2,
    });
  }, 20000);

  it("não esquece reteste negativo ao morrer antes da próxima leitura", async () => {
    const h = lab();
    await h.launch("confirm");
    const { run } = h.snapshot();
    await h.launch("fail-read", run);
    expect(await h.launch("resume", run, 1803)).toMatchObject({
      delivery_status: "failed",
      child_receipts: [
        { node: "a", status: "failed" },
        { node: "b", status: "validated" },
      ],
    });
    expect(h.actions("write")).toEqual(["a", "b"]);
  }, 20000);

  it("só lança a obrigação ainda pendente e só depois de conferir a primeira", async () => {
    const h = lab();
    await h.launch("first");
    const { run } = h.snapshot();
    expect(h.actions("spawn")).toEqual(["a"]);
    expect(await h.launch("resume", run)).toMatchObject({ delivery_status: "validated" });
    expect(h.actions("write")).toEqual(["a", "b"]);
    const events = readFileSync(join(h.root, "efeitos"), "utf8");
    expect(events).toMatch(/read a[\s\S]+spawn b/u);
    expect(h.snapshot().spend).toEqual(paid);
  }, 20000);

  it.each([
    ["effect", "dupla"],
    ["confirm", "dupla"],
    ["complete", "dupla"],
    ["effect", "segundo"],
    ["confirm", "primeiro"],
    ["effect", "remover"],
    ["confirm", "remover"],
    ["confirm", "destinos"],
    ["effect", "colisão"],
    ["effect", "opcional"],
    ["confirm", "material"],
    ["effect", "tarefa"],
  ] as const)(
    "recusa sem substituir a prova e retoma por ID (%s, %s)",
    async (phase, change) => {
      const h = lab();
      expect(await h.launch(phase)).toEqual({ killed: true });
      const before = h.snapshot();
      const versions = h.versions();
      const attempt = await h.launch("change-" + change, before.run);
      const rejected = h.snapshot();
      const resumed = await h.launch("resume", before.run, 1803);
      expect(h.actions("spawn")).toEqual(["a", "b"]);
      expect(h.actions("write")).toEqual(["a", "b"]);
      expect(h.versions()).toEqual(versions);
      expect(attempt).toMatchObject({ delivery_status: "failed" });
      expect(rejected).toEqual(before);
      expect(h.snapshot().spend).toEqual(before.spend);
      expect(resumed).toMatchObject({
        delivery_status: phase === "effect" ? "failed" : "validated",
        child_recovery: {
          entries: [
            { node: "a", phase: "collected" },
            { node: "b", phase: phase === "effect" ? "uncertain" : "collected" },
          ],
        },
        tokens_spent_total: phase === "effect" ? 30 : 60,
      });
    },
    25000,
  );

  it("aceita nova ordem dos nós mantendo as mesmas obrigações", async () => {
    const h = lab();
    await h.launch("confirm");
    const { run } = h.snapshot();
    expect(await h.launch("change-ordem", run)).toMatchObject({ delivery_status: "validated" });
    expect(h.actions("spawn")).toEqual(["a", "b"]);
    expect(h.actions("read").sort()).toEqual(["a", "b"]);
    expect(h.snapshot().spend).toEqual(paid);
  }, 20000);

  it("continua avaliando a nova regra explícita nos cálculos sem recibo de filho", async () => {
    const h = lab("calculado");
    expect(await h.launch("normal")).toMatchObject({ delivery_status: "validated" });
    const { run } = h.snapshot();
    expect(await h.launch("change-regra", run)).toMatchObject({ delivery_status: "failed" });
    expect(await h.launch("resume", run)).toMatchObject({ delivery_status: "failed" });
    expect(await h.launch("explicit", run)).toMatchObject({ delivery_status: "validated" });
    expect(h.actions("spawn")).toEqual(["a", "b"]);
  }, 25000);
});
