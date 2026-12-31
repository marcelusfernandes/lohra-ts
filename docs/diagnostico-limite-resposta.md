# O que fazer quando o chat retorna RESPONSE_TOO_LARGE

O transporte interrompe a leitura quando o corpo da resposta ultrapassa o limite de bytes. Por padrão, aceita 4.000.000 bytes e recusa a partir de 4.000.001. A verificação acontece antes da interpretação do JSON ou dos eventos SSE, tanto no caminho de `fetch` quanto no HTTP nativo.

## Ler o resultado

O chat termina com código 1 e mostra a fase, o limite e o mínimo observado em stderr. Uma resposta que excedeu o limite por um byte pode produzir a seguinte linha.

```text
error: RESPONSE_TOO_LARGE (response_body: limit=4000000 bytes, observed>=4000001 bytes)
```

No `chat --json`, o campo `error` preserva o código original. O trecho abaixo mostra apenas os campos relevantes. O objeto `transport_diagnostic` é específico dessa falha.

```json
{
  "completed": false,
  "error": "RESPONSE_TOO_LARGE",
  "transport_diagnostic": {
    "code": "RESPONSE_TOO_LARGE",
    "phase": "response_body",
    "limit_bytes": 4000000,
    "observed_bytes_at_least": 4000001
  }
}
```

O contador inclui o bloco inteiro que ultrapassou o limite. Podia haver mais dados por chegar. Espaços, comentários e metadados SSE também ocupam bytes. Mesmo uma resposta útil curta pode atingir o teto. O diagnóstico não permite deduzir o tamanho do texto final, o consumo de tokens ou a causa no provedor. Os quatro campos excluem o corpo, o raciocínio, os cabeçalhos e as credenciais. Outros campos da saída normal do chat podem conter o pedido do usuário e resultados de ferramentas. Revise-os antes de compartilhar.

## Retomar com segurança

O transporte não repete automaticamente o pedido que excedeu o teto. Uma ferramenta pode ter sido executada antes da interrupção. Confira `api_calls`, `tool_calls`, `usage_total` e o estado real do destino antes de repetir uma escrita. O uso anterior conhecido continua no resultado. Um valor ausente não significa consumo zero. Consulte [efeitos parciais e retomada](chat-falha-parcial.md).

## Reproduzir

Execute `npm run prova -- diagnostico-limite-resposta`. Servidores locais com credenciais fictícias enviam JSON e eventos SSE fragmentados com texto multibyte, no limite e um byte acima dele. O teste de chat também confere uma escrita, uma falha no segundo pedido e a ausência de uma terceira chamada. O teste de `fetch` com limite de quatro bytes e um bloco de oito verifica que o contador registra a quantidade recebida.
