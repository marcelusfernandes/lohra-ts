# Modelos de reserva dos provedores

Revisão de 31/12/2026 para a [issue #1137](https://github.com/marcelusfernandes/lohra-ts/issues/1137).

## Como o Lohra escolhe o modelo

Quando você escolhe um provedor sem indicar o modelo, o chat e o onboarding podem usar o primeiro ID de `fallbackModels` em `src/providers/registry.ts`. Essa escolha local dispensa a consulta ao catálogo. O restante da lista serve, por exemplo, para anunciar os modelos no servidor local. Uma falha na chamada do chat não dispara uma tentativa automática com o segundo ID.

Para reproduzir a configuração da prova de conceito com a Anthropic, defina `LOHRA_PROVIDER=anthropic` e `LOHRA_MODEL_ANTHROPIC=claude-sonnet-5-5`. A escolha específica do provedor prevalece sobre a reserva. No chat, `--model` tem precedência. O provedor ainda precisa de credencial válida.

O comando de catálogo consulta o endpoint derivado de `baseUrl` quando há chave. Ele mantém a lista vazia e informa `skipped` na ausência de chave ou `error` se a consulta falhar. Assim é possível distinguir a lista local das permissões efetivas da conta. O `doctor` verifica a configuração local. A rota `openai-codex` por assinatura continua usando a configuração ou o catálogo do Codex, sem reserva fixa.

## Modelos escolhidos sem configuração explícita

| Provedor e fonte consultada                                        | Modelo inicial                    | Auxiliar           | Janela do modelo inicial em tokens |
| ------------------------------------------------------------------ | --------------------------------- | ------------------ | ---------------------------------: |
| [Anthropic](https://platform.claude.com/docs/en/models/overview)   | `claude-opus-4-8`                 | `claude-haiku-5-5` |                          1.000.000 |
| [OpenAI](https://developers.openai.com/api/docs/models/gpt-6-luna) | `gpt-6-luna`                      | `gpt-6-luna`       |                          1.050.000 |
| [OpenRouter](https://openrouter.ai/api/v1/models)                  | `openai/gpt-4o-mini`              | —                  |                            128.000 |
| [DeepSeek](https://api-docs.deepseek.com/api/list-models/)         | `deepseek-flash`                  | `deepseek-flash`   |                          1.048.576 |
| [Groq](https://console.groq.com/docs/models)                       | `openai/gpt-oss-120b`             | —                  |                            131.072 |
| [Together](https://docs.together.ai/docs/serverless/models)        | `deepseek-ai/DeepSeek-V4.1-Flash` | —                  |                          1.000.000 |
| [Gemini](https://aistudio.google.com/docs/models/gemini-helium)    | `gemini-helium`                   | —                  |                          1.048.576 |
| [xAI](https://docs.grok.com/developers/models/grok-4.7)            | `grok-4.7`                        | `grok-4.3`         |                            500.000 |

O traço indica que o perfil continua sem chamadas auxiliares automáticas para título e resumo. O OpenRouter mantém o destino anterior enquanto o ID permanece no catálogo público. Escolha outro ID com `LOHRA_MODEL_OPENROUTER`. O catálogo público consultado anunciou suporte a `tools`, `tool_choice` e `max_tokens` nos quatro IDs de reserva dessa rota.

Para a janela de contexto, a configuração explícita e o catálogo em cache têm precedência sobre os valores estáticos da tabela. Os pisos conservadores de 200.000 da Anthropic e 128.000 da OpenAI continuam valendo para IDs desconhecidos nesses perfis. O limite de saída por requisição é independente.

## Compatibilidade a conferir

- A [Anthropic](https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools) aceita a escolha forçada de ferramenta em Opus 4.8 e Haiku 5.5. Sonnet 5.5, Sonnet 5.6 e Opus 5.5 recusam `tool_choice` do tipo `tool` ou `any` com HTTP 400. Reserve esses IDs para chamadas sem escolha forçada. Na prova de conceito com [Sonnet 5.5](https://platform.claude.com/docs/en/models/sonnet-5-5/overview), omita também `--temperature`. O chat comum já omite esse campo por padrão. Alguns nós de workflow enviam uma escolha forçada, conforme a [#1150](https://github.com/marcelusfernandes/lohra-ts/issues/1150).
- A [agenda da OpenAI](https://developers.openai.com/api/docs/deprecations) marca a retirada de GPT-4o e GPT-4o mini em **14/01/2027**. O perfil de chave da OpenAI agora usa [GPT-6 Luna](openai-luna-tools.md) como reserva e auxiliar. Confira configurações explícitas que ainda apontem para os IDs antigos. Com ferramentas, selecione esforço `none` ou deixe o campo ausente.
- A [DeepSeek](https://api-docs.deepseek.com/guides/thinking_mode) exige preservar `reasoning_content` em chamadas seguintes com ferramentas no modo de raciocínio padrão. O adaptador atual descarta esse campo. O segundo pedido pode falhar com HTTP 400. Evite depender dessa rota para trabalho autônomo com ferramentas até validar o ciclo completo na [#1149](https://github.com/marcelusfernandes/lohra-ts/issues/1149).
- O [Gemini 4](https://aistudio.google.com/docs/thought-signatures?generate-content=true#openai) exige que a chamada seguinte devolva a assinatura opaca associada à ferramenta. Em um teste local com a resposta simulada do Gemini 4 Neon, o adaptador descartou `extra_content.google.thought_signature` na conversão. O provedor pode recusar o segundo pedido mesmo depois de a ferramenta ter alterado o destino. Confira o efeito antes de repetir a operação. A correção está na [#1152](https://github.com/marcelusfernandes/lohra-ts/issues/1152).
- A [Together](https://docs.together.ai/docs/administration/api-keys) documenta `api.together.ai`. O registro ainda usa `api.together.xyz`. Ambos responderam HTTP 401 à consulta pública de modelos sem chave. A disponibilidade do novo ID no domínio anterior depende de validação autenticada.

## Estimativas de custo

No JSON do chat, `cost` estima apenas o custo do modelo principal. Já `usage_total` inclui também os tokens informados pelas chamadas auxiliares de título e resumo. Quando houver `aux_calls`, considere essas chamadas separadamente para estimar o custo completo do turno.

A estimativa de Sonnet 5.5, Sonnet 5.6, Opus 4.8 e Opus 5.5 usa a [tarifa global da Anthropic](https://platform.claude.com/docs/en/about-claude/pricing) com escrita em cache de cinco minutos. Haiku 5.5 muda de tarifa acima de 100.000 tokens por pedido. O uso agregado de várias chamadas perde essa divisão, por isso o valor fica indisponível. O mesmo limite de cálculo se aplica a [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) acima de 272.000 tokens de entrada por requisição. A estimativa automática do Luna fica `null` em todos os turnos. A [tarifa do GPT-4o mini](https://developers.openai.com/api/docs/models/gpt-4o-mini) segue compatível com a tabela anterior. Para outros IDs sem preço definido, a estimativa continua `null`. Esse valor não significa custo zero.

## Verificação

Execute `npm run prova -- modelos-reserva` para verificar a seleção, as preferências, os resultados de catálogo sem chave e com erro simulado, as janelas e os exemplos de preço. A consulta às fontes oficiais e ao catálogo público da OpenRouter confirma os IDs publicados. A execução real do chat usa a assinatura do Codex. Nenhuma inferência paga com chaves dos oito provedores foi executada nesta revisão.
