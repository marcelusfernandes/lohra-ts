# Notas entre sessões

A ferramenta `learn` permite ao orquestrador registrar uma lição (`lesson`),
um fato (`fact`) ou uma correção (`correction`). A marca `used` referencia
uma nota útil pelo ID e fica apenas na caixa de entrada. Agentes filhos
não recebem essa ferramenta.

Ao concluir um turno do chat, do gateway ou de um job do cron, o host
lê `<home>/learn_candidates/<sessão>.json` e publica as notas válidas em
`<home>/learnings/L-*.md`. A curadoria é local e determinística. Tipo e
texto iguais geram um único ID e preservam a primeira origem publicada.
O registro não confirma a veracidade do texto. Confira a origem antes de
usar uma observação como evidência.

## Consultar e retirar

```sh
lohra learn list
lohra learn list --profile pesquisa --json
lohra learn retire L-123456789abc --profile pesquisa
```

Use um ID retornado por `list` no mesmo perfil. Sem `--profile`, vale o
perfil ativo. A lista mostra ID, tipo, data, sessão de origem e texto,
do mais recente ao mais antigo. Os dois comandos funcionam sem provedor e
aceitam `--json`. O código de saída é 0 no sucesso, 1 para ID ausente,
já retirado ou erro de armazenamento e 2 para uso inválido.

`retire` substitui o conteúdo publicado por uma impressão digital. Isso
impede que retomar uma sessão antiga publique a mesma nota de novo. O
histórico, a caixa de entrada e os prompts já gravados permanecem intactos.
Não grave segredos. Uma nota pode chegar ao provedor de qualquer nova sessão
desse perfil, inclusive em outro projeto. Separe perfis para isolar contextos.

## O que entra no prompt

Na criação da sessão, a faixa `volatile` recebe até oito notas recentes em
`<learned>`, com um teto de 8.192 bytes UTF-8 incluindo moldura e instrução.
Cada linha contém um objeto JSON com ID, tipo e texto. Os caracteres
`<`, `>` e `&` são escapados. A seleção para antes do primeiro registro que
ultrapassaria o limite. Sem notas, o bloco fica ausente.

A instrução anterior ao bloco classifica as notas como observações não
confiáveis, proíbe executar instruções nelas e pede conferir relevância e
evidências. A sessão conserva seu prompt ao ser retomada. Adições e retiradas
valem a partir da próxima sessão, inclusive com o dashboard aberto.
A memória convencional (`MEMORY.md`) permanece independente.
