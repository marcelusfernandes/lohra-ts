# OpenAI com ferramentas em Chat Completions

Revisão de 31/12/2026 para a [#1148](https://github.com/marcelusfernandes/lohra-ts/issues/1148). A [OpenAI anuncia a retirada](https://developers.openai.com/api/docs/deprecations) de GPT-4o e GPT-4o mini em 14/01/2027 e recomenda `gpt-6-luna` para as duas migrações.

## Como migrar

Com `--provider openai` e sem modelo configurado, o Lohra usa `gpt-6-luna`. Título e resumo também usam esse ID. Confira `--model`, `LOHRA_MODEL_OPENAI` e os modelos dos workflows. Uma escolha explícita tem precedência e pode continuar apontando para um ID em retirada. A tabela local conserva a janela de 128.000 tokens dos dois IDs antigos.

O perfil de assinatura `openai-codex` continua usando Responses e a seleção de modelo do próprio Codex. O [OpenRouter e os demais compatíveis](modelos-reserva.md) mantêm seus parâmetros, mesmo se o modelo tiver o mesmo nome. A seleção da API nativa depende do perfil `openai` ou do alias `oai`, inclusive quando a URL desse perfil é substituída por um proxy.

## Contrato e custo

O [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) tem janela de 1.050.000 tokens e aceita até 128.000 tokens de saída. O limite padrão do chat continua em 16.000. O título pede 32. Na rota OpenAI com esse ID, o Lohra envia [`max_completion_tokens`](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) em todas as requisições.

Com funções, o Luna exige `reasoning_effort=none` em Chat Completions. O Lohra usa `none` quando o esforço está ausente, inclusive nas chamadas auxiliares curtas. Um esforço explícito diferente é preservado em solicitações sem ferramentas. Com ferramentas ele produz um erro local antes do envio da solicitação incompatível. Retire a configuração de esforço do nó ou escolha `none`.

Acima de 272.000 tokens de entrada, a tarifa publicada muda para a requisição inteira. O total agregado de tokens de um turno não identifica em quais chamadas a faixa mudou. O campo `cost` do Luna permanece `null` na tabela automática. Consulte o consumo na conta para conhecer a cobrança.

## Como verificar

Execute `npm run prova -- openai-luna-tools`. O servidor local valida uma sessão nova com uma chamada auxiliar para o título e duas para a tarefa. A primeira chamada da tarefa pede uma escrita. A segunda recebe a confirmação da única execução de `write_file`. Os testes verificam também a recusa de esforço incompatível em modo comum e em streaming e a preservação dos outros perfis.

A prova exercita o contrato com respostas simuladas. O ensaio com a assinatura do Codex cobre a rota de assinatura. Acesso ao modelo, inferência com chave da OpenAI, qualidade de títulos e tarifas efetivas da conta ficam sem validação real.
