#!/bin/sh
# Cria uma issue completa: valida o padrão de seções, deriva complexity:* do
# header "Tamanho", cria pela API REST (gh api; o GraphQL de gh issue create é
# recusado nas sessões em nuvem, #1207), liga ao épico pai por sub-issue NATIVA
# e imprime a URL. Uso:
#   create-issue.sh --title T --body-file F --milestone M [--labels a,b] [--parent N] [--repo o/r] [--dry-run]
set -eu

REPO="marcelusfernandes/lohra-ts"; TITLE=""; BODY=""; MILESTONE=""; LABELS=""; PARENT=""; DRY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --title) TITLE=$2; shift 2 ;;
    --body-file) BODY=$2; shift 2 ;;
    --milestone) MILESTONE=$2; shift 2 ;;
    --labels) LABELS=$2; shift 2 ;;
    --parent) PARENT=$2; shift 2 ;;
    --repo) REPO=$2; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    *) echo "create-issue: argumento desconhecido: $1" >&2; exit 2 ;;
  esac
done
[ -n "$TITLE" ] && [ -n "$BODY" ] && [ -n "$MILESTONE" ] || { echo "create-issue: --title, --body-file e --milestone são obrigatórios" >&2; exit 2; }
[ -f "$BODY" ] || { echo "create-issue: corpo não encontrado: $BODY" >&2; exit 2; }

# 1. padrão de seções — presença E ordem (fail-closed: falta uma ou está fora
#    de ordem, não cria). Proof e Files (issue #44) são lidos por máquina.
PREV=0; ANTERIOR="(início)"
for s in "## User Story" "## Contexto" "## Cenário atual" "## Problema" "## Consequências do problema" "## O que é a solução" "## Resultado esperado com a solução" "## Acceptance Criteria" "## Proof" "## Files" "## Fora de escopo" "## Referências"; do
  # `##` (script) ou `###` (formulário issue.yml renderiza labels como h3)
  LINE=$(grep -n "^##\{1,2\} ${s#\#\# }" "$BODY" | head -1 | cut -d: -f1)
  [ -n "$LINE" ] || { echo "create-issue: seção ausente no corpo: $s" >&2; exit 2; }
  [ "$LINE" -gt "$PREV" ] || { echo "create-issue: seção fora de ordem: '$s' (linha $LINE) precisa vir depois de '$ANTERIOR' (linha $PREV)" >&2; exit 2; }
  PREV=$LINE; ANTERIOR=$s
done

# 2. complexity:* derivada do header — única fonte
SIZE=$(sed -n 's/^> \*\*Tamanho:\*\* *\([SML]\).*/\1/p' "$BODY" | head -1)
[ -n "$SIZE" ] || { echo "create-issue: header '> **Tamanho:** S|M|L — …' ausente" >&2; exit 2; }
LABELS="complexity:$SIZE${LABELS:+,$LABELS}"

if [ "$DRY" -eq 1 ]; then
  printf 'dry-run: gh api repos/%s/milestones?state=open&per_page=100 (resolve o número de "%s")\n' "$REPO" "$MILESTONE"
  printf 'dry-run: gh api -X POST repos/%s/issues --input - (title, body, milestone; labels: %s)\n' "$REPO" "$LABELS"
  [ -n "$PARENT" ] && printf 'dry-run: gh api -X POST repos/%s/issues/%s/sub_issues -F sub_issue_id=<id de #novo>\n' "$REPO" "$PARENT"
  exit 0
fi

# Confere na resposta da API que os rótulos e o milestone pedidos voltaram:
# sem push access a REST os descarta em silêncio (#1207).
confere_aplicado() {  # $1 resposta JSON, $2 rótulos (vírgulas), $3 número do milestone ou vazio
  printf '%s' "$1" | jq -e --arg l "$2" --arg m "$3" '
    ([.labels[]?.name] as $tem | ($l | split(",") | map(select(length > 0))) | all(. as $x | $tem | index($x)))
    and ($m == "" or ((.milestone.number // -1) | tostring) == $m)' >/dev/null
}

# Milestone pelo título exato, entre os abertos; ausente recusa antes de criar.
MILESTONES=$(gh api "repos/$REPO/milestones?state=open&per_page=100")
MS=$(printf '%s' "$MILESTONES" | jq -r --arg t "$MILESTONE" '[.[] | select(.title == $t) | .number][0] // empty')
[ -n "$MS" ] || { echo "create-issue: milestone aberto não encontrado: $MILESTONE" >&2; exit 2; }

PAYLOAD=$(jq -n --arg t "$TITLE" --rawfile b "$BODY" --argjson m "$MS" --arg l "$LABELS" \
  '{title: $t, body: $b, milestone: $m, labels: ($l | split(",") | map(select(length > 0)))}')
OUT=$(printf '%s' "$PAYLOAD" | gh api -X POST "repos/$REPO/issues" --input -)
URL=$(printf '%s' "$OUT" | jq -r '.html_url // empty')
NUM=$(printf '%s' "$OUT" | jq -r '.number // empty')
ID=$(printf '%s' "$OUT" | jq -r '.id // empty')
[ -n "$URL" ] && [ -n "$NUM" ] && [ -n "$ID" ] || { echo "create-issue: resposta da criação sem número/URL/id: $OUT" >&2; exit 1; }
confere_aplicado "$OUT" "$LABELS" "$MS" \
  || { echo "create-issue: issue $URL criada, mas os rótulos ($LABELS) ou o milestone ($MILESTONE) não ficaram nela — sem push access a API os descarta" >&2; exit 1; }
if [ -n "$PARENT" ]; then
  gh api -X POST "repos/$REPO/issues/$PARENT/sub_issues" -F sub_issue_id="$ID" >/dev/null \
    || { echo "create-issue: issue #$NUM criada, mas o vínculo com #$PARENT FALHOU" >&2; exit 1; }
fi
echo "$URL"
