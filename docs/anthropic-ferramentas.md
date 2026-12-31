# Ferramentas obrigatórias na Anthropic

Se uma folha de workflow usa `tool_less: true` com um esquema de resposta, selecione `claude-haiku-5-5` ou `claude-opus-4-8` no campo `model` da folha ou na rota que ela herda. O Lohra exige uma chamada à ferramenta sintética `StructuredOutput` na primeira requisição. Os argumentos dessa chamada carregam a resposta da folha. As ferramentas operacionais continuam desativadas.

## Compatibilidade dos modelos de reserva

| ID na API Messages  | Escolha automática | Ferramenta obrigatória | `temperature` na API |
| ------------------- | ------------------ | ---------------------- | -------------------- |
| `claude-sonnet-5-5` | Sim                | Não                    | Omitir ou usar `1`   |
| `claude-sonnet-5-6` | Sim                | Não                    | Omitir ou usar `1`   |
| `claude-opus-5-5`   | Sim                | Não                    | Omitir ou usar `1`   |
| `claude-haiku-5-5`  | Sim                | Sim                    | Omitir ou usar `1`   |
| `claude-opus-4-8`   | Sim                | Sim                    | Omitir ou usar `1`   |

Com escolha automática, o Lohra envia as definições disponíveis e omite `tool_choice`. O modelo decide se usa uma ferramenta. A [documentação da Anthropic](https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools#forcing-tool-use) lista os modelos que rejeitam `tool` e `any` com HTTP 400. O [exemplo oficial de seleção de ferramentas](https://platform.claude.com/cookbook/tool-use-tool-choice) confirma as duas opções no Haiku 5.5. O adaptador do Lohra força uma ferramenta pelo nome com `tool`. Ele não emite `any`.

## Quando o Lohra recusa a configuração

- **Ferramenta obrigatória.** Após resolver o modelo da folha, o executor verifica a compatibilidade antes de abrir a sessão do filho. Em caso de falha, retorna `tool_choice_unsupported` com o ID e duas alternativas. O workflow pode registrar a tentativa de executar a folha. Nenhuma requisição de modelo ou execução de ferramenta acontece nessa folha. A política permanece obrigatória e a troca de modelo cabe ao operador.
- **Temperatura.** Na linha de comando, omita `--temperature`. O [parser de `lohra chat`](../src/cli/arg-spec.ts) não oferece essa opção e a rejeita antes de iniciar o chat. Nas integrações que passam a opção diretamente a `runChat`, o Lohra verifica o valor antes de gerar o título ou compactar o histórico. Se o valor for incompatível, inclusive `0`, a função retorna código `2`, `api_calls: 0` e a orientação no campo `error` do JSON. O adaptador também valida a escolha e a temperatura ao montar uma requisição.

Os guias do [Sonnet 5.5](https://platform.claude.com/docs/en/models/sonnet-5-5/overview) e do [Haiku 5.5](https://platform.claude.com/docs/en/models/haiku-5-5/overview) orientam a evitar parâmetros de amostragem. A [tabela por versão da API](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration#sampling-parameters) detalha a exceção para `anthropic-version: 2023-06-01`, usada em `src/transports/client.ts`. Nos modelos da tabela acima, o único valor explícito aceito para `temperature` é `1`. O Lohra o preserva. Na [versão 2026-10-21](https://platform.claude.com/docs/en/build-with-claude/working-with-messages), qualquer valor explícito gera erro.

## Limites da verificação

A validação local cobre os cinco IDs exatos de [reserva](modelos-reserva.md) na API Messages. Outros IDs e rotas, inclusive via OpenRouter, mantêm o comportamento anterior. A lista não indica quais modelos estão habilitados na conta.

Execute `npm run prova -- anthropic-ferramentas` para verificar as requisições simuladas, a recusa antes do envio e a orientação exibida no workflow. A prova dispensa inferência paga. Fontes consultadas em 31/12/2026 para a [#1150](https://github.com/marcelusfernandes/lohra-ts/issues/1150).
