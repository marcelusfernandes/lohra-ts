# Listar sessões na retomada

Para localizar uma conversa anterior, use `session_search` com `{"mode":"browse"}`.
A ferramenta retorna `ok` e uma lista `sessions` em ordem decrescente de início.
A consulta inclui até 50 sessões por padrão e exclui as arquivadas e as de
orquestração. Cada item traz o identificador, o título, o modelo, a sessão
pai, o início, o fim, o motivo de encerramento e a contagem de mensagens.

`message_count` indica quantas mensagens estão ativas. Uma sessão vazia tem
contagem `0`. Se a coluna estiver nula, a resposta preserva `null`.
Para abrir o histórico de uma sessão, passe seu identificador em
`{"mode":"read","session_id":"…"}`. Para buscar um termo nas mensagens,
use `{"mode":"discovery","query":"…"}`.

## Precisão da contagem

O SQLite devolve os inteiros como `bigint`. Antes de enviar a listagem à
ferramenta ou ao gateway, `SessionRepository.listSessions()` usa
`nullableInteger` para converter apenas `message_count` em um número seguro
para JavaScript. Se o valor exceder a faixa segura, a listagem falha com
`SQLITE_INTEGER_UNSAFE`. A leitura mantém o valor original no banco.

## Verificação

Execute `npm run prova -- listar-sessoes`. A prova usa um banco SQLite
temporário e verifica o JSON de `browse`, os filtros, a ordem, o limite,
a compatibilidade com o gateway, a busca e a leitura. Os testes incluem
o maior inteiro seguro e uma contagem que perderia precisão na conversão.
