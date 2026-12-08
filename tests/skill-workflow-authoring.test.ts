import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const skillPath = resolve(root, "assets/skills/workflow-authoring/SKILL.md");
const skill = readFileSync(skillPath, "utf8");

// Issue #257: a PR #253 (Closes #231) mudou `resolveInlineSchema`
// (`src/workflow/schema.ts`) para aceitar, além de um objeto inline, uma
// string que deve existir em `schemas` — a mesma resolução de `schema_ref`.
// A skill `workflow-authoring` ficou para trás descrevendo `schema` como
// aceitando só um objeto inline. Este teste prende a doutrina nova contra
// deriva futura.
describe("workflow-authoring skill: doutrina de schema", () => {
  it("descreve `schema` como objeto inline OU nome de `schemas`, igual a resolveInlineSchema", () => {
    const sentence = skill.match(/Give a leaf `schema`[\s\S]*?matters\s+downstream\*\*\./u)?.[0];
    expect(sentence, "SKILL.md deve conter a frase sobre `schema`/`schema_ref`").toBeDefined();

    // Prosa em markdown pode quebrar linha em qualquer ponto (não é prensada
    // byte a byte, seguindo o precedente de tests/t22-docs.test.ts); colapsa
    // o whitespace antes de comparar contra as frases-chave.
    const text = (sentence ?? "").replace(/\s+/gu, " ");

    // Continua descrevendo o objeto inline — não é para sumir, é para
    // ganhar a alternativa.
    expect(text).toMatch(/inline JSON-Schema object/u);

    // A alternativa de nome-string, resolvida contra `schemas` do mesmo
    // jeito que `schema_ref` — o fato que estava faltando.
    expect(text).toMatch(/name string/u);
    expect(text).toMatch(/key in `schemas`/u);
    expect(text).toMatch(/same lookup as `schema_ref`/u);

    // A frase antiga — só objeto inline, sem menção à alternativa — não
    // pode reaparecer depois da correção.
    expect(text).not.toMatch(/schema` \(an inline JSON-Schema object\) or `schema_ref`/u);
  });
});

it("§8 orienta a salvar a edição adaptada com a referência e o hash da original", () => {
  const section = skill.match(/^## 8\. [\s\S]*?(?=^## )/mu)?.[0]?.replace(/\s+/gu, " ");
  expect(section).toContain("`name` fetches one validated `{ref, hash, spec}`");
  expect(section).toContain(
    "When saving an adapted edition, pass `revises: {ref, hash}` from `workflow_templates({name})` to `workflow_save`.",
  );
});

describe("workflow-authoring: conferir o resultado antes de confiar no placar", () => {
  const text = skill.replace(/\s+/gu, " ");
  const library = skill.match(/^## 8\. [\s\S]*?(?=^## )/mu)?.[0]?.replace(/\s+/gu, " ") ?? "";

  it("exige verificar entradas e saídas mesmo em complete, inclusive se o CSV faltar", () => {
    const row = skill.match(/^\| `complete` .*$/mu)?.[0] ?? "";
    expect(row).toMatch(/verify .*inputs.*outputs/iu);
    expect(row).toMatch(/missing CSV.*incomplete/iu);
    expect(text).not.toMatch(/Trust it|certified as a reusable template/iu);
  });

  it("distingue placar por edição de evidência para escolher e salvar", () => {
    expect(library).toMatch(/`stats`.*per `ref`.*`revisions`.*`template_hash`/u);
    expect(library).toMatch(/before choosing.*check.*inputs.*outputs/iu);
    expect(library).toMatch(/before saving.*verify.*result/iu);
    expect(library).toContain("`meta.origin.revises`");
    expect(library).toMatch(/\$\{args\.x\}.*`inputs`/u);
    expect(library).not.toMatch(/prefer a template that keeps finishing|Close but not right/iu);
    expect(library).toMatch(/explicit.*choice.*compatible .*active/iu);
    expect(library).toMatch(/trial.*as.is.*adapt.*fail.*escalat/iu);
    expect(library).toMatch(/demoted.*fallback.*ref.*hash/iu);
    expect(library).toMatch(/complete.*delivery_status.*validated/iu);
  });

  it("distingue texto e resposta estruturada, com restrições mantidas nas retentativas", () => {
    expect(text).toMatch(/`tool_less: true`.*no operational tools.*retries/iu);
    expect(text).toMatch(/without a schema.*text.*only.*`StructuredOutput`/iu);
    expect(text).toMatch(/parallel`.*declared branch object.*`tool_less: true`.*`schema_ref`/u);
    expect(text).not.toMatch(/never schema-validated|branches carry no schema/u);
    expect(text).toMatch(/sandbox.*`terminal`.*before dispatch/iu);
    expect(text).toMatch(/`output_truncated`.*partial/iu);
    expect(text).toMatch(/`tool_choice_unsupported`.*compatible route/iu);
  });
});
