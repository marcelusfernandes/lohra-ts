# Sandbox de arquivos e terminal nos workflows

## Onde autorizar a leitura

O `read_file` de um nó `call` usa a mesma sandbox das folhas. Ele pode ler a pasta
do run (`<home>/runs/<run_id>/work-<n>`) e as raízes de `fs_allow` em
`<home>/workflow_policy.json`. A pasta do perfil segue `LOHRA_HOME`, com o padrão
`~/.lohra` ou `%LOCALAPPDATA%\lohra` no Windows.

Sem o arquivo ou com JSON inválido, a política só permite arquivos na pasta do run.
Uma leitura fora das raízes autorizadas retorna `path is outside the workflow working scope`.
Em um teste real, essa recusa levou o nó `escalate` a pausar o run.

Para conceder apenas leitura ao diretório de entrada, use uma raiz `ro`.

```json
{ "fs_allow": [{ "path": "~/tickets", "mode": "ro" }] }
```

Em `fs_allow`, um caminho simples concede leitura e escrita. O formato
`{path, mode}` aceita `ro` para leitura ou `rw` para leitura e escrita. Um
`call` só lê, então `ro` basta. A lista `egress_allow` permite hosts do
`web_fetch` por igualdade, por exemplo `["example.com"]`. O serviço relê a
política ao iniciar ou retomar o workflow.

## Arquivos e terminal nas folhas

No Windows e em sistemas POSIX, uma folha com ferramentas e sem contaminação
(`taint`) segue a mesma política. Caminhos relativos partem do diretório atual do
processo, que pode ficar fora da pasta do run.

| Destino da folha                                            | `read_file` | `write_file` | `terminal` |
| ----------------------------------------------------------- | ----------- | ------------ | ---------- |
| Pasta do run ou raiz autorizada com `rw`                    | Permite     | Permite      | Recusa     |
| Raiz autorizada apenas com `ro`                             | Permite     | Recusa       | Recusa     |
| Qualquer outra pasta, inclusive a do chat se não autorizada | Recusa      | Recusa       | Recusa     |

Com `taint`, a folha também perde a leitura e a escrita. A sandbox recusa o
`terminal` antes de iniciar o comando, pois o diretório inicial de um processo
não limita os arquivos que ele pode acessar. Mesmo uma permissão `rw` vale
apenas para as ferramentas de arquivo. Use essas ferramentas com caminhos
autorizados. A recusa entra em `sandbox_refusals` e, sozinha, não altera o
status final do run.

O terminal do chat fora da sandbox de folhas mantém suas próprias regras de
aprovação. A tabela descreve as três ferramentas integradas e não garante
isolamento de processos ou de serviços MCP externos.
