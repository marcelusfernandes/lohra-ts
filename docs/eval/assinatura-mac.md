# Assinatura Codex na avaliação do Mac

Antes de **cada tentativa** da #1241, o coletor local deve comprovar a rota
e o modelo planejados. A função `preflightSubscription` da #1254 executa
duas sondas locais e prepara os argumentos da tarefa. Nenhuma sonda envia
um prompt ou inicia uma inferência.

## Preparação

1. Em um checkout limpo do SHA a medir, use Node 22, `npm ci` e
   `npm run build`. Fixe o modelo esperado antes da sonda. Use o mesmo
   binário compilado na sonda e na tarefa.
2. Crie pastas descartáveis para a tarefa, `HOME` e `LOHRA_HOME`. Crie
   `LOHRA_HOME/profiles/ensaio`. O piloto usa `LOHRA_HOME/home` para
   `HOME`, separado do perfil. Use caminhos absolutos, sem `..`. A sonda
   recusa a raiz do sistema e confere os caminhos reais, inclusive o
   destino dos links. Mantenha a tarefa, o CLI, o login e os temporários
   separados entre si e das pastas de estado. Proteja o CLI e os arquivos
   de configuração e login contra escritas do autor da tarefa. Arquivos
   verificados com mais de um link físico impedem a coleta.
3. Preserve o `CODEX_HOME` original do operador. Se estiver ausente no
   ambiente original, use o diretório `.codex` do usuário. O login permanece
   nesse local. A preferência por assinatura já deve estar autorizada.
   No piloto, um link em `LOHRA_HOME/auth.json` apontou para a configuração
   de preferência já existente do Lohra. Esse link deve apontar para fora
   da tarefa. Não copie credenciais, vincule arquivos de tokens ao perfil,
   altere consentimento ou renove o login para a avaliação. A sonda recusa
   `oauth.json` ou `.env` na base ou no perfil. Os arquivos de login,
   configuração e catálogo do Codex devem ficar na origem, sem
   redirecionamento.
4. Monte um ambiente novo com `HOME`, `LOHRA_HOME`, `CODEX_HOME` e, quando
   necessário, `PATH`, `TMPDIR`, `TZ`, `LANG`, `npm_config_offline` e
   `npm_config_update_notifier`. Se passar `PATH`, use apenas pastas
   absolutas de confiança, separadas da tarefa. Reserve um `TMPDIR`
   exclusivo se precisar definir essa variável. A sonda fixa o modo sem
   assistente, sem cores e com a consulta ao Ollama limitada ao endereço
   local de teste. Não inclua chaves ou variáveis de escolha de provedor.

## Sonda local

Execute o coletor com `node --import tsx` fora do CI. As variáveis do exemplo
vêm do plano e da preparação acima.

```ts
import { preflightSubscription } from "./scripts/eval/acceptance-subscription.ts";

const route = preflightSubscription({ cliPath, cwd, env, profile: "ensaio", model });
const { auth_route, has_api_key } = route.evidence;
console.log(JSON.stringify({ model: route.evidence.model, auth_route, has_api_key }));
```

O `doctor --json` precisa confirmar o perfil, os diretórios, o provedor
padrão `openai-codex` e a ausência de chaves e de login OAuth próprio
do Lohra. Exige-se assinatura ativa na base e no perfil, com a mesma
preferência (`auto` ou `subscription`) e `subscription_divergence` igual
a `false`. Mesmo com `ok` igual a `true`, um aviso no perfil, na assinatura,
no login ou no provedor interrompe a coleta antes da próxima sonda.
O `auth status` precisa confirmar a mesma preferência,
o consentimento e o login do Codex com validade comprovada. A função compara
o modelo planejado com o padrão local que o chat resolveria no perfil ativo
ou no catálogo do Codex. Uma sonda inválida ou inconclusiva interrompe a
coleta. Não tente outra rota. A opção `--provider` do eval convencional
não comprova assinatura.

Só com liberação para executar a tarefa, reutilize o mesmo `cliPath` e
`cwd`, com `route.env` e os argumentos `[...route.args, prompt]`. O modelo
vai fixado em `--model`. Não registre respostas brutas, ambiente, conta ou
credenciais. Uma sonda comprova a configuração local naquele instante.
Ela não confirma a aceitação pelo servidor, a versão interna do modelo,
o saldo disponível nem o isolamento de processos da tarefa. O operador
precisa garantir que os caminhos e arquivos conferidos permaneçam protegidos
entre a checagem e a execução.

## Prova

`npm run prova -- rota-assinatura-mac` usa apenas CLI simulada. O plano de
testes da [PR #1258](https://github.com/marcelusfernandes/lohra-ts/pull/1258)
registra o SHA avaliado, o resumo da prova e a sonda local no Mac sem chat.
O registro da sonda contém apenas os três campos abaixo.

```json
{ "model": "gpt-6.3-astra", "auth_route": "subscription", "has_api_key": false }
```
