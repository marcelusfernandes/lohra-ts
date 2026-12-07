# Folhas de workflow sem ferramentas operacionais

Use `tool_less: true` quando a folha deve responder apenas com os dados do
prompt, por exemplo para revisar uma proposta que veio de uma etapa anterior.

```json
{
  "id": "review",
  "type": "agent",
  "prompt": "Revise a proposta: ${draft}",
  "tool_less": true
}
```

- Sem schema, a folha responde em texto. O catálogo enviado ao provedor fica
  vazio. Uma chamada operacional inventada pelo modelo recebe uma recusa
  explícita antes de chegar à sandbox ou ao registro de ferramentas.
- Com `schema` ou `schema_ref`, a única ferramenta oferecida é
  `StructuredOutput`. O runtime intercepta os argumentos como resposta e
  valida o resultado. A escolha é forçada apenas no primeiro pedido de cada
  turno. As iterações seguintes continuam sem acesso a ferramentas reais.
- A restrição acompanha a folha nas correções de schema e em novas tentativas.
  Em um `pipeline`, o estágio continua controlando seu próprio orçamento de
  retentativas. Em `parallel`, configure o campo em cada ramo declarado como
  objeto. Em `judge_panel`, a opção em `synthesize` vale apenas para a síntese.

## Impacto nos workflows existentes

Antes, uma folha marcada com `tool_less: true` ainda podia chamar ferramentas
operacionais. Se ela depende de leitura de arquivo ou outra ação, passe os dados
como entrada ou mova a ação para um nó com as permissões necessárias.
Omitir o campo ou usar `false` mantém o catálogo normal da folha e as
[restrições da sandbox](workflow-sandbox.md). A configuração não concede
permissões adicionais.
