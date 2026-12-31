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
   `LOHRA_HOME/profiles/ensaio`. Mantenha estado, configuração, binário e
   login fora do diretório de trabalho. Proteja esses arquivos contra
   escritas do autor da tarefa. Passe os caminhos absolutos.
3. Preserve o `CODEX_HOME` original do operador. Se estiver ausente no
   ambiente original, use o diretório `.codex` do usuário. O login permanece
   nesse local. A preferência por assinatura já deve estar autorizada.
   No piloto, um link em `LOHRA_HOME/auth.json` apontou para a configuração
   de preferência já existente do Lohra. Não copie credenciais, vincule
   arquivos de tokens ao perfil, altere consentimento ou renove o login
   para a avaliação.
4. Monte um ambiente novo com `HOME`, `LOHRA_HOME`, `CODEX_HOME` e, quando
   necessário, `PATH`, `TMPDIR`, `TZ`, `LANG`, `npm_config_offline` e
   `npm_config_update_notifier`. A sonda fixa o modo sem assistente, sem
   cores e com a consulta ao Ollama limitada ao endereço local de teste.
   Não inclua chaves, arquivo `.env` ou variáveis de escolha de provedor.

## Sonda local

Execute o coletor com `node --import tsx` fora do CI. As variáveis do exemplo
vêm do plano e da preparação acima.

```ts
import { preflightSubscription } from "./scripts/eval/acceptance-subscription.ts";

const route = preflightSubscription({ cliPath, cwd, env, profile: "ensaio", model });
const { auth_route, has_api_key } = route.evidence;
console.log(JSON.stringify({ model: route.evidence.model, auth_route, has_api_key }));
```

O `doctor --json` precisa confirmar o perfil, os diretórios, a assinatura
ativa, o provedor padrão `openai-codex` e a ausência de chaves e de login
OAuth próprio do Lohra. O `auth status` precisa confirmar a mesma preferência,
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
o saldo disponível nem o isolamento de processos da tarefa.

## Prova

`npm run prova -- rota-assinatura-mac` usa apenas CLI simulada. Em
31/12/2026, no Mac, o CLI compilado no SHA
`b2bde5bb52479c6a5312d35617d2d283a8f7e430` forneceu esta evidência local
sem executar chat.

```json
{ "model": "gpt-6.3-astra", "auth_route": "subscription", "has_api_key": false }
```
