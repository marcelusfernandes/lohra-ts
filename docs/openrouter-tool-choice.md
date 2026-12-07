# Recusa de escolha de ferramenta na OpenRouter

Um nó de revisão com `schema_ref` e `tool_less: true` pode exigir a resposta
pela função sintética `StructuredOutput`. Na rota Chat Completions, Lohra
declara a função em `tools` com o schema nos parâmetros e envia
`tool_choice: {"type":"function","function":{"name":"StructuredOutput"}}`.

Se o provedor devolver HTTP 400 e recusar explicitamente essa opção ou sua
combinação com raciocínio, o diagnóstico `tool_choice_unsupported` indica que
aquela requisição foi recusada. Confira as opções de raciocínio e a capacidade
de escolher uma função específica na rota. Se necessário, selecione manualmente
uma rota compatível e repita a revisão mantendo o schema. O diagnóstico não
troca modelos nem converte a falha em aprovação.

A orientação usa uma mensagem fixa. O detector verifica o início da mensagem
de erro e, quando há um invólucro da OpenRouter, lê no máximo uma camada de
`error.metadata.raw` com até 16.384 unidades UTF-16. Uma menção no prompt ou
um argumento malformado não basta. Um 400 genérico continua como `unknown`.

## Alcance da prova

`npm run prova -- openrouter-tool-choice` usa um transporte HTTP simulado.
Ele compara os corpos serializados com a mesma função, schema, modelo, mensagens,
temperatura e limite de tokens. A única diferença é a presença de `tool_choice`.
A fixture devolve uma recusa no caso forçado e texto no controle livre. Ela
confirma a serialização, a classificação e a proteção da mensagem exibida.
Não identifica qual intermediário recusou uma chamada real nem estabelece
incompatibilidade geral de um modelo. Uma resposta em texto livre, por si só,
não comprova suporte à escolha forçada.
