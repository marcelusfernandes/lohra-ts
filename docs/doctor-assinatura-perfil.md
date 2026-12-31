# Assinatura do perfil no `lohra doctor`

Ao executar `lohra doctor --profile demo`, leia o aviso `profile` junto com
`provider`. O aviso compara a assinatura do perfil com a da base. A linha
`provider` informa se o diagnóstico encontrou um provedor para a rota escolhida.

| Assinatura no perfil | Assinatura na base | Rota com preferência `auto`              | Orientação se quiser igualar a assinatura à da base |
| -------------------- | ------------------ | ---------------------------------------- | --------------------------------------------------- |
| Ativa                | Desligada          | `subscription`, mesmo com chave presente | `lohra auth disable --profile demo`                 |
| Desligada            | Ativa              | `api_key`, mesmo sem chave               | `lohra auth enable --profile demo`                  |

Essas ações são opcionais. O diagnóstico apenas lê a configuração. Um perfil sem
`auth.json` próprio herda a configuração da base. Nesse caso, assim como em
perfis com a mesma ativação ou na ausência de perfil, não há aviso de divergência.

## Como interpretar o JSON

Com `--json`, o aviso aparece em `checks` com `name: "profile"` e
`state: "warn"`. Em `environment`, confira os seguintes campos.

- `subscription_active` e `base_subscription_active` indicam a ativação no perfil
  e na base. Quando diferem, `subscription_divergence` é `true`.
- `auth_route` leva em conta a preferência. Por exemplo, `api_key` pode ser a
  rota de um perfil com assinatura ativa. Exigir `subscription` com assinatura
  desligada produz `unusable`.
- `has_api_key` indica se há alguma chave entre os provedores conhecidos pelo
  diagnóstico. O diagnóstico não executa inferência nem comprova consumo ou cobrança.

## Seleção explícita de provedor

Quando a assinatura diverge e a rota é `api_key`, a linha `provider` distingue
a seleção por `LOHRA_PROVIDER` da presença de chave para o provedor escolhido.
Por exemplo, se só há uma chave da Anthropic e `LOHRA_PROVIDER=openai`,
`has_api_key` é `true` e falta a chave da OpenAI. O diagnóstico preserva a
saída 0 para um provedor reconhecido mesmo sem a respectiva chave. Isso por
si só não garante que o chat funcione.

Um nome desconhecido gera uma orientação para corrigir ou remover
`LOHRA_PROVIDER`. Se o Ollama estiver disponível com um modelo, a saída
continua 0 e o aviso orienta a seleção explícita de Ollama. Sem essa alternativa
local, a saída é 2. Na rota `subscription`, a assinatura mantém a precedência.

O aviso pode coexistir com `ok: true` e saída 0. Uma falha, como a falta de
provedor utilizável, mantém a saída 2. A avaliação estrita da #1254 continua
podendo recusar a divergência mesmo com saída 0.

## Verificação

`npm run prova -- doctor-assinatura-perfil` exercita a CLI em texto e JSON com
diretórios e credenciais fictícios e uma sonda Ollama simulada. A matriz
confere as duas direções do aviso, as preferências, a seleção de provedor por
variável de ambiente e os controles sem divergência.
