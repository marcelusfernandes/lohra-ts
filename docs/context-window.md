# Janela efetiva de contexto

Como o runtime decide "quantos tokens cabem nesta chamada" quando não há
metadado explícito vindo do provedor — pré-requisito da compactação (milestone
"Janela de contexto: compactar antes de estourar", issue #250, sub-issue do
épico #230). Este documento descreve a precedência hoje; a estimativa de
tokens do histórico (#251) e a compactação de verdade (#252) consomem esta
resolução — `resolveTurnContextWindow` (`src/conversation/compaction.ts`)
chama `resolveContextWindow` a cada turno, dentro do preflight de
compactação (`docs/context-compaction.md`).

## A função

`resolveContextWindow` (`src/providers/context-window.ts`) é pura — recebe
tudo pronto, nenhuma I/O dentro dela — e devolve `{ tokens, source }`:
`source` sempre diz qual nível decidiu, nunca um número "no escuro".

```ts
resolveContextWindow({
  provider: "openai",
  model: "gpt-4o-mini-2024-07-18",
  override, // number | null | undefined
  catalog, // ContextWindowCatalog | null | undefined
  profile, // ProviderProfile
});
// => { tokens: 128000, source: "table" }
```

## Precedência (do mais para o menos específico)

1. **`override`** — config explícita, hoje só `LOHRA_CONTEXT_WINDOW`
   (`src/config/context-window-env.ts`). Um valor inválido (não inteiro, `<=
0`, string com lixo) nunca cai silenciosamente para o próximo nível: lança
   `LOHRA_CONTEXT_WINDOW_INVALID:<valor bruto>` na leitura da variável, e a
   própria `resolveContextWindow` lança `CONTEXT_WINDOW_INVALID_OVERRIDE:<valor>`
   se receber um `override` numérico fora do domínio (não inteiro ou `<= 0`)
   — a validação nunca é opcional, mesmo chamando a função pura direto.
2. **`catalog`** — o cache do catálogo do provedor (`loadWindowsCache`,
   issue #249, `src/catalog/windows-cache.ts`), por modelo exato. Um modelo
   ausente do cache ou com janela `null` (provedor não relatou) cai para o
   próximo nível. O único chamador vivo hoje, o preflight de compactação
   (`resolveTurnContextWindow`, `src/conversation/compaction.ts:141`), passa
   `catalog: undefined` de propósito — decisão registrada em
   `docs/context-compaction.md`, "Fora de escopo desta issue" — então esse
   nível nunca decide nesse caminho; cai direto para `table`.
3. **`table`** — `ProviderProfile.modelWindows`
   (`src/providers/registry.ts`), por **prefixo mais longo** do id do
   modelo: um id datado como `gpt-4o-mini-2024-07-18` casa com a entrada
   `gpt-4o-mini`, não com `gpt-4o`, porque `gpt-4o-mini` é o prefixo mais
   longo presente na tabela que ainda é prefixo do id. Depois do prefixo
   casado, só um separador (`-`, `.`, `:`, `/`, `@`) ou o fim do id fecha o
   casamento — mesma regra de `priceKey`/`lookup` em
   `src/pricing/estimate.ts:48-51` — então `gpt-4` nunca casa com um futuro
   `gpt-45`. Uma entrada com valor inválido (não inteiro, `<= 0`) nunca
   vence, mesmo sendo o prefixo mais longo.
4. **`provider`** — `ProviderProfile.defaultContextWindow`, o piso do
   provedor, usado quando o modelo não está em nenhuma tabela.
5. **`default`** — `200000`, quando nada acima resolveu (provedor sem piso
   configurado, como `ollama`, onde a janela real depende do modelo local
   que a pessoa escolheu rodar).

## A tabela estática (`src/providers/registry.ts`)

Pequena e datada de propósito: os modelos que cada perfil usa (`fallbackModels` e
`defaultAuxModel`) e alguns mantidos só para seleção explícita, como `gpt-4o`. A
fonte e a data ficam em comentário no próprio perfil. Nunca inventada — um modelo sem
fonte verificável fica fora da tabela e cai no piso do provedor (nível 4) ou no
default global (nível 5), nunca num número chutado.

A lista de modelos e janelas é a do registry; este documento não a repete porque ela
muda a cada atualização de catálogo. Hoje os perfis `glm` e `kimi` usam modelos sem
janela na tabela, por falta de fonte verificada.

Anthropic, OpenAI e `CODEX_PROVIDER` têm piso de provedor (`defaultContextWindow`):
200k para Claude, 128k para OpenAI e 1.050.000 para `CODEX_PROVIDER`.
`CODEX_PROVIDER` resolve a assinatura e não fixa modelo: o modelo vem da configuração
do Codex ou de seleção explícita, e `gpt-5.5` é o único com janela verificada na
tabela dele. Um modelo de assinatura fora da tabela cai no piso, não no default
global. Nos provedores sem piso, um modelo fora da tabela cai direto no default de 200000.

## Override por config: `LOHRA_CONTEXT_WINDOW`

Lida por `resolveContextWindowOverride` (`src/config/context-window-env.ts`),
que não segue o padrão "inválido vira aviso e cai no default" de
`positiveIntEnv` (`src/orchestration/limits.ts`): aqui, um valor inválido é
sempre um erro nomeado (`LOHRA_CONTEXT_WINDOW_INVALID:<valor bruto>`) —
ausente ou em branco é o único caso que devolve `null` (nenhum override, sem
avisar nada, porque não configurar não é um erro).

## Prompt caching e a janela efetiva (issue #586, P10)

O prompt caching da rota Anthropic (`docs/system-prompt.md`, seção própria)
não muda em nada como esta função resolve a janela — `estimateRequestTokens`
(`src/context/token-estimate.ts`) segue contando o `system` inteiro
(achatado via `systemPromptText` quando chega como as três faixas), sem
desconto por cache: o preflight de compactação continua conservador mesmo
quando o provedor de fato cobra menos pelo prefixo cacheado. A troca real é
de CUSTO, não de tokens contados aqui: a primeira chamada de um prefixo
(cache write) custa ~25% a mais que sem cache; só a partir da segunda
chamada com o mesmo prefixo o cache read (bem mais barato que input normal)
compensa — um turno de uma iteração só paga o prêmio, nunca o desconto.

## Fora de escopo desta issue

- Esta função por si só não decide _quando_ compactar; quem decide é o
  preflight de compactação (#252, `docs/context-compaction.md`), que a
  chama através de `resolveTurnContextWindow`.
- Modelos futuros sem fonte verificável (lista acima) não entram na tabela
  agora; entram quando houver uma fonte real a citar.
