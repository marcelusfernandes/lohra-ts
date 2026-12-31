# Como verificar a rede usada pelo terminal

Para executar testes com dependências já instaladas e evitar a consulta
automática de atualização do npm, use as duas opções no próprio comando POSIX.

```sh
npm_config_offline=true npm_config_update_notifier=false npm test
```

As opções valem para essa execução. Um script do projeto ainda pode abrir
conexões. Se a tarefa exige isolamento, restrinja a saída do processo e dos
filhos no ambiente de execução. Verifique a política com um destino de teste
controlado e registre as conexões permitidas e negadas. Um código de saída
zero só indica que o comando terminou com sucesso.

## O que cada camada controla

- **Inferência remota.** A rota da assinatura Codex precisa alcançar o provedor
  para obter a resposta ([cliente Responses, linhas 685–703](../src/transports/client.ts#L685-L703)).
  Uma restrição aplicada a todo o processo também pode impedir essa chamada.
- **Chat comum.** O Lohra verifica a aprovação do comando. No POSIX, o
  pseudoterminal recebe o ambiente do processo. A aprovação do comando não
  restringe as conexões dos programas que ele inicia
  ([terminal](../src/tools/terminal.ts)).
- **Chat com `--terminal-mac`.** No Mac, a [opção por tarefa](terminal-macos.md)
  nega rede ao comando e aos descendentes sob o perfil supervisionado.
  A inferência do Lohra, a web e as ferramentas MCP mantêm suas rotas.
  Rode `npm run prova -- escopo-terminal-mac` para comparar os pedidos
  de pai e filho a um servidor local com o controle no PTY comum.
- **Folhas de workflow com sandbox.** A correção da [#1075](https://github.com/marcelusfernandes/lohra-ts/issues/1075)
  recusa `terminal` antes de iniciar o processo. Autorizar uma pasta com
  `fs_allow` mantém essa recusa. A lista `egress_allow` limita os destinos
  de `web_fetch` ([sandbox, linhas 188–206](../src/workflow/sandbox.ts#L188-L206)).
  Veja [as regras das folhas](workflow-sandbox.md).

## O que medimos

Em três rodadas no macOS arm64 com Node 22.22.3 e npm 10.9.8, cada comando
`npm run conferir` terminou com código zero e gravou a soma 42. A tabela
mostra quantos pedidos chegaram ao servidor local em **cada** rodada.

| Opções do npm                          | GET /npm | GET /canary |
| -------------------------------------- | -------: | ----------: |
| Padrão                                 |        1 |           0 |
| Só `npm_config_offline=true`           |        1 |           0 |
| Só `npm_config_update_notifier=false`  |        0 |           0 |
| Ambas                                  |        0 |           0 |
| Ambas e um `fetch` explícito do script |        0 |           1 |

O servidor respondeu como um registro do npm. O notificador consultou
`/npm` para verificar a versão. O script acessou `/canary`. O controle usou um
cache novo a cada execução e confirmou o valor de `offline` com
`npm --no-update-notifier config get offline`. As contagens podem variar
com a versão, o cache e a detecção de CI. Elas descrevem apenas os acessos
ao servidor de teste.

## Reproduzir sem consultar um registro externo

Na raiz do checkout já compilado, com `node_modules` presente, execute o
bloco em macOS com Node 22 e npm 10.9.8. O exemplo usa o executor interno
do PTY diretamente, sem inferência ou credenciais. A política externa de
`sandbox-exec` limita as conexões de saída ao loopback. Se o utilitário
estiver ausente, use um ambiente com restrição equivalente antes de rodar
o teste. Cada caso cria e remove um projeto sem dependências, com pasta
pessoal, cache e temporários próprios.

```sh
policy='(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))'
env -i PATH="$(dirname "$(command -v node)"):/usr/bin:/bin" SHELL=/bin/sh \
  /usr/bin/sandbox-exec -p "$policy" node --input-type=module <<'NODE'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { executeTerminalPty } from './dist/tools/terminal.js'

for (const [offline, notifier, probe] of [[0,1,0],[1,1,0],[0,0,0],[1,0,0],[1,0,1]]) {
  const cwd = mkdtempSync('/tmp/lohra-npm-')
  const calls = []
  const server = createServer((req, res) => {
    calls.push(req.method + ' ' + req.url)
    res.setHeader('Content-Type', 'application/json')
    res.end('{"name":"npm","dist-tags":{"latest":"10.9.8"},"versions":{"10.9.8":{"name":"npm","version":"10.9.8"}}}')
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    Object.assign(process.env, {
      HOME: cwd, TMPDIR: cwd, npm_config_cache: cwd + '/cache',
      npm_config_userconfig: cwd + '/user.npmrc', npm_config_globalconfig: cwd + '/global.npmrc',
      npm_config_registry: url, npm_config_fetch_retries: '0',
      npm_config_offline: String(!!offline), npm_config_update_notifier: String(!!notifier)
    })
    writeFileSync(cwd + '/package.json', JSON.stringify({ scripts: { conferir: 'node teste.mjs' } }))
    const get = probe ? "await fetch('" + url + "canary')\n" : ''
    writeFileSync(cwd + '/teste.mjs', get + "import {writeFileSync} from 'node:fs'\nwriteFileSync('soma', String(30+10+2))")
    const run = async command => {
      const r = JSON.parse(await executeTerminalPty({ cwd, command, timeout: 10 }))
      assert.equal(r.exit_code, 0, r.stderr)
      return r.stdout.trim()
    }
    assert.equal(await run('npm --no-update-notifier config get offline'), String(!!offline))
    assert.equal(calls.length, 0)
    await run('npm run conferir')
    assert.equal(readFileSync(cwd + '/soma', 'utf8'), '42')
    console.log({ offline, notifier, probe, calls })
  } finally {
    server.closeAllConnections()
    server.close()
    rmSync(cwd, { recursive: true, force: true })
  }
}
NODE
```
