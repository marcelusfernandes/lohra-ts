#!/bin/sh
# Abre a PR da branch atual contra main, ligada à issue: body no template com
# `Closes #N` em texto puro, os Acceptance Criteria da issue como checklist e as
# seções `## Proof` e `## Files` copiadas (aviso se a issue for anterior a #44);
# labels e milestone herdados; verificação pós-criação lendo a PR de volta.
# Só REST (gh api): o GraphQL de gh issue view / gh pr create / gh pr view é
# recusado nas sessões em nuvem (#1207).
# Uso: open-pr.sh --issue N [--issue M ...] [--refs K ...] [--title T] [--repo o/r] [--dry-run]
# A primeira --issue dá título, labels e milestone; os AC de todas viram checklist.
set -eu
REPO="marcelusfernandes/lohra-ts"; ISSUES=""; REFS=""; TITLE=""; DRY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --issue) ISSUES="$ISSUES $2"; shift 2 ;;
    --refs) REFS="$REFS $2"; shift 2 ;;
    --title) TITLE=$2; shift 2 ;;
    --repo) REPO=$2; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    *) echo "open-pr: argumento desconhecido: $1" >&2; exit 2 ;;
  esac
done
[ -n "$ISSUES" ] || { echo "open-pr: --issue N é obrigatório (regra issue-first)" >&2; exit 2; }
FIRST=${ISSUES# }; FIRST=${FIRST%% *}
BRANCH=$(git rev-parse --abbrev-ref HEAD)

# Confere na resposta da API que os rótulos e o milestone pedidos voltaram:
# sem push access a REST os descarta em silêncio (#1207).
confere_aplicado() {  # $1 resposta JSON, $2 rótulos (vírgulas), $3 número do milestone ou vazio
  printf '%s' "$1" | jq -e --arg l "$2" --arg m "$3" '
    ([.labels[]?.name] as $tem | ($l | split(",") | map(select(length > 0))) | all(. as $x | $tem | index($x)))
    and ($m == "" or ((.milestone.number // -1) | tostring) == $m)' >/dev/null
}
[ "$BRANCH" != "main" ] || { echo "open-pr: não se abre PR a partir da main" >&2; exit 2; }

# primeira issue: título, labels, milestone
META=$(gh api "repos/$REPO/issues/$FIRST")
ITITLE=$(printf '%s' "$META" | jq -r .title)
# labels de tipo/complexidade sim; estado (state:*), estrutura (epic), gate (human) e
# veredito (review:*) são da issue, não da PR (follow-up das PRs #30/#37, issue #35)
LABELS=$(printf '%s' "$META" | jq -r '.labels | map(.name) | map(select(test("^(state:|review:)") | not)) | map(select(. != "epic" and . != "human")) | join(",")')
MILESTONE=$(printf '%s' "$META" | jq -r '.milestone.title // empty')
MILESTONE_NUM=$(printf '%s' "$META" | jq -r '.milestone.number // empty')
[ -n "$TITLE" ] || TITLE=$ITITLE

BODY=$(mktemp)
trap 'rm -f "$BODY"' EXIT
{
  echo "## Resumo"; echo
  echo "<!-- preencher: o que muda e por quê -->"; echo
  for n in $ISSUES; do echo "Closes #$n"; done
  for n in $REFS; do echo "Refs #$n"; done
  echo
  echo "## Test plan"; echo
  echo '- [ ] `npm run build`, `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test` verdes'
  echo "- [ ] dogfooding real (Codex e/ou OpenRouter): exit 0, error null, tool_calls — ou N/A citando a chave tocada (git-workflow.md passo 4)"; echo
  for n in $ISSUES; do
    # gh fora do pipe: uma falha dele aborta com a causa real (set -e)
    IRAW=$(gh api "repos/$REPO/issues/$n")
    IBODY=$(printf '%s' "$IRAW" | jq -r '.body // ""')
    # secao.sh (#79): `##` ou `###` (formulário issue.yml); vai até o próximo
    # heading de nível igual ou superior (um `###` interno fica) ou até o fim
    # do corpo (a última seção não perde a última linha).
    secao() { printf '%s\n' "$IBODY" | sh "$(dirname "$0")/secao.sh" "$1"; }
    AC=$(secao "Acceptance Criteria" | grep '^- \[' || true)
    [ -n "$AC" ] || { echo "open-pr: a issue #$n não tem bloco '## Acceptance Criteria' com itens" >&2; exit 2; }
    echo "## Acceptance Criteria (copiados da issue #$n)"; echo; printf '%s\n' "$AC"; echo
    # Proof e Files (issue #44): copiados da issue; issue anterior ao padrão só avisa
    PROOF=$(secao "Proof" || true); FILES=$(secao "Files" || true)
    [ -n "$PROOF" ] || echo "open-pr: aviso — a issue #$n não tem '## Proof' (anterior ao padrão #44); preencha na PR" >&2
    [ -n "$FILES" ] || echo "open-pr: aviso — a issue #$n não tem '## Files' (anterior ao padrão #44); preencha na PR" >&2
    echo "## Proof (da issue #$n)"; echo
    printf '%s\n' "${PROOF:-<!-- a issue não declara Proof; declare aqui o comando -->}"; echo
    echo '<!-- cole `.prova/<slug>/resumo.json` abaixo, ou "N/A — classe docs/process sem prova executável" e o que a substitui -->'
    echo '```json'; echo '```'; echo
    echo "## Files (da issue #$n)"; echo
    printf '%s\n' "${FILES:-<!-- a issue não declara Files; liste os globs tocados -->}"; echo
  done
} > "$BODY"

PAYLOAD=$(jq -n --arg t "$TITLE" --arg h "$BRANCH" --rawfile b "$BODY" '{title: $t, head: $h, base: "main", body: $b}')
PATCH=$(jq -n --arg l "$LABELS" --arg m "$MILESTONE_NUM" \
  '{labels: ($l | split(",") | map(select(length > 0)))} + (if $m == "" then {} else {milestone: ($m | tonumber)} end)')

if [ "$DRY" -eq 1 ]; then
  printf 'dry-run: gh api -X POST repos/%s/pulls --input - (head=%s, base=main, title=%s)\n' "$REPO" "$BRANCH" "$TITLE"
  printf 'dry-run: gh api -X PATCH repos/%s/issues/<nova PR> --input - (labels: %s; milestone: %s)\n' "$REPO" "$LABELS" "${MILESTONE:--}"
  printf 'dry-run: gh api repos/%s/pulls/<nova PR> (confere a linha Closes #N no corpo lido de volta)\n' "$REPO"
  echo "dry-run: body ↓"; cat "$BODY"; exit 0
fi

OUT=$(printf '%s' "$PAYLOAD" | gh api -X POST "repos/$REPO/pulls" --input -)
URL=$(printf '%s' "$OUT" | jq -r '.html_url // empty')
NUM=$(printf '%s' "$OUT" | jq -r '.number // empty')
[ -n "$URL" ] && [ -n "$NUM" ] || { echo "open-pr: resposta da criação sem número/URL: $OUT" >&2; exit 1; }
APLICADO=$(printf '%s' "$PATCH" | gh api -X PATCH "repos/$REPO/issues/$NUM" --input -) \
  || { echo "open-pr: PR $URL criada, mas aplicar rótulos e milestone FALHOU" >&2; exit 1; }

# Verificação: o fechamento automático depende da linha `Closes #N` em texto
# puro no corpo (closingIssuesReferences só existe no GraphQL).
confere_aplicado "$APLICADO" "$LABELS" "$MILESTONE_NUM" \
  || { echo "open-pr: PR $URL criada, mas os rótulos ($LABELS) ou o milestone (${MILESTONE:--}) não ficaram na PR — sem push access a API os descarta" >&2; exit 1; }
PRRAW=$(gh api "repos/$REPO/pulls/$NUM")
PRBODY=$(printf '%s' "$PRRAW" | jq -r '.body // ""')
for n in $ISSUES; do
  printf '%s\n' "$PRBODY" | tr -d '\r' | grep -qx "Closes #$n" \
    || { echo "open-pr: PR $URL criada, mas o corpo não tem a linha 'Closes #$n' em texto puro — a issue não fecharia no merge" >&2; exit 1; }
done
printf '  closes=%s  %s\n' "$(echo $ISSUES | tr ' ' ',')" "$(printf '%s' "$APLICADO" | jq -r '"labels=\([.labels[]?.name] | join(","))  milestone=\(.milestone.title // "-")"')"
echo "$URL"
