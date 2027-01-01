# Preparar duas versões para comparação

Use `prepareCandidate` no coletor do [eval](eval.md), fora do projeto em
avaliação. A função cria uma pasta com a referência e outra com a versão
local, antes de executar qualquer teste do projeto. A preparação por si
só não avalia o código nem altera o [aceite de comando](aceite-comando.md).

## Como usar

Em um coletor TypeScript executado com `node --import tsx`, passe a pasta
física da origem, um diretório temporário separado e o SHA completo de um
commit local escolhido previamente. O exemplo pressupõe que o operador
autorizou a árvore `lib` inteira e o arquivo `package.json`. Prefira listar
arquivos individuais quando a árvore contiver outros materiais.

```ts
import { prepareCandidate } from "./scripts/eval/candidate.ts";

async function preparar(source: string, tempRoot: string, reference: string, signal: AbortSignal) {
  const prepared = await prepareCandidate({
    source,
    tempRoot,
    reference,
    scope: ["lib", "package.json"],
    limits: { maxFiles: 20, maxFileBytes: 262144, maxBytes: 1048576, timeoutMs: 10000 },
    signal,
  });
  try {
    await prepared.verify();
    return prepared.receipt;
  } finally {
    await prepared.cleanup();
  }
}
```

O exemplo confere e remove as cópias. Para inspecioná-las, use
`prepared.base` e `prepared.candidate` dentro do bloco `try`. Mantenha o objeto,
o índice detalhado (`prepared.index`), os controles e as observações em um
coletor confiável, fora das duas pastas. A terceira pasta é exclusiva do
leitor Git. Conceda à tarefa apenas a sua própria raiz de escrita, nunca
`tempRoot`. O [terminal restrito no Mac](terminal-macos.md) permite leitura
fora da raiz. A execução comparativa e a observação independente pertencem
à [#1277](https://github.com/marcelusfernandes/lohra-ts/issues/1277).

## O que é conferido

- **Referência.** O SHA de 40 dígitos hexadecimais minúsculos identifica
  um commit. Os arquivos vêm dos objetos Git, com os bytes originais e
  modo 0644 ou 0755. Um HEAD posterior, os atributos de exportação e os
  filtros do checkout não alteram a cópia.
- **Índice.** O coletor registra o caminho relativo, o modo Git e o objeto
  de cada entrada no escopo. A lista é independente do disco. Se um
  arquivo for alterado no índice e restaurado no disco, o digest do índice
  muda mesmo com duas cópias de conteúdo idêntico. `git add -N` declara uma
  intenção e pode produzir a mesma linha de `ls-files --stage` de um arquivo
  vazio adicionado. Na preparação e em `verify()`, o coletor compara os
  nomes do índice com os de `diff-index --cached --ita-invisible-in-index`
  contra a árvore vazia. Uma intenção pendente no escopo causa
  `index-intent`. Arquivos vazios efetivamente adicionados são aceitos.
  A ausência de suporte à opção do Git interrompe a conferência.
- **Candidata.** Vale o estado do disco no momento da coleta, com inclusões,
  exclusões, alterações posteriores ao índice e permissões comuns dos
  arquivos. Uma pasta selecionada inclui também arquivos ignorados pelo
  Git. Os diretórios criados são privados. Não se reproduzem donos, ACLs,
  atributos estendidos ou datas.
- **Atualidade.** `verify()` relê o índice do escopo e a origem e confere
  a árvore inteira de cada cópia, inclusive inclusões. Usa identidade física,
  datas de modificação e mudança de estado, modo e conteúdo. Substituir um
  arquivo por outro com os mesmos bytes invalida a prova. Uma alteração
  alheia que mude os metadados de uma pasta examinada também pode invalidá-la.

Publique apenas `receipt`. Ele contém `reference` e os hashes SHA-256 do
escopo (`scopeSha256`), do índice (`indexSha256`), dos inventários de caminhos,
modos e bytes (`baseSha256`, `candidateSha256`) e da origem com identidades
físicas (`sourceSha256`). Os hashes permitem comparar valores conhecidos.
Proteja o relatório. A conferência física usa também os dados privados da
instância e termina com a limpeza.

## Caminhos com vários níveis

Ao selecionar `lib/sub/a`, o coletor verifica os ancestrais `lib` e
`lib/sub` no commit fixado e no índice. Um link, submódulo ou arquivo
regular no lugar de um diretório causa `tree-ancestor` na referência ou
`index-ancestor` no índice. Um ancestral ausente permite a inclusão do
arquivo novo. O coletor repete a conferência do índice em `verify()`.

Duas grafias que o Git distingue podem identificar a mesma entrada no
volume local. Para conferir até os ancestrais que já desapareceram do disco,
o coletor cria diretórios vazios para os componentes autorizados em uma
pasta privada no mesmo volume. Consulta cada grafia do Git com `lstat`
nessa pasta, um componente por vez. A identidade de dispositivo e inode
determina se, por exemplo, `ß` e `ẞ` designam o mesmo nome em cada nível
do caminho. A consulta não segue links e a pasta é removida após a medição.
Uma grafia equivalente à do caminho completo, mas diferente da autorizada,
impede a coleta.

O Git lista os nomes da referência e do índice sem filtro de caminho.
Essas listas transitam em memória com limites próprios de 16 MiB,
262.144 entradas e 4.096 bytes por nome completo, em UTF-8. Os nomes
alheios ao escopo não são gravados nem incluídos no recibo. A consulta de
modos, objetos e conteúdo continua restrita aos caminhos autorizados.
Somente os arquivos selecionados consomem as cotas por versão abaixo.

Use uma pasta temporária privada no mesmo volume da origem. Dispositivos
diferentes impedem a preparação com `volume`. Se a sonda de nomes falhar,
a preparação recusa o resultado com `volume-probe` e tenta a limpeza.

## Limites e recusas

Os caminhos relativos usam `/`, sem componentes vazios, atalhos, sobreposição
ou segmentos `.` e `..`. Cada entrada do escopo deve alcançar pelo menos um
arquivo na referência, no índice ou no disco. São permitidos até 256 alvos
explícitos, 32 componentes e 1.024 bytes por caminho e 4.096 entradas por
inventário físico. A coleta exige nomes UTF-8 em NFC e recusa links
simbólicos, arquivos com mais de um link físico, arquivos especiais,
submódulos e conflitos de índice. Nomes típicos de credenciais, como
`.env`, `.npmrc`, `.ssh` e chaves `.pem`, e o diretório `.git` causam recusa.
O operador deve excluir dados privados com outros nomes antes de autorizar
a coleta. Não há inspeção de segredos no conteúdo.

| Limite                                | Padrão | Máximo |
| ------------------------------------- | -----: | -----: |
| Arquivos por versão, inclusive índice |    256 |  1.024 |
| Bytes por arquivo                     |  1 MiB |  4 MiB |
| Bytes por versão, inclusive índice    |  8 MiB | 32 MiB |
| Prazo por preparação ou conferência   |   15 s |   60 s |

Os limites da API são inteiros positivos em bytes, arquivos e milissegundos.
O prazo inclui os subprocessos Git. O cancelamento por `AbortSignal` e o
prazo são conferidos entre operações. Uma chamada síncrona de disco já em
curso pode atrasar a interrupção. A limpeza continua mesmo após o cancelamento.

Use um repositório Git local convencional, com `.git` físico, banco de
objetos íntegro e confiável e índice regular de até 64 MiB. A coleta usa
`/usr/bin/git` em ambiente próprio, sem a configuração do autor, hooks,
busca remota, checkout ou atualização do índice. A referência precisa
estar disponível localmente. Não use worktrees com `.git` em arquivo,
objetos alternativos ou checkout esparso.

Use volumes locais e ancestrais estáveis em um host confiável, sem outros
escritores ou montagens nas áreas de trabalho. A preparação verifica
dispositivo, inode e caminho físico e relê as cópias. No Mac, a abertura
dos arquivos usa `O_NOFOLLOW_ANY` para recusar links em qualquer componente.
A coleta não é uma transação atômica do sistema de arquivos. Mudanças
concorrentes desfeitas entre conferências podem escapar da observação.

Uma falha lança `CandidateError`. Registre `code` e `cleanupFailed` em
separado. Por exemplo, `cancelled` pode vir acompanhado de falha de limpeza.
A preparação tenta limpar as próprias pastas quando falha. Depois do sucesso,
chame sempre `cleanup()` e preserve também a causa original se uma conferência
e a limpeza falharem. A limpeza recusa uma raiz substituída e tenta remover
as demais. Uma nova chamada conserva o diagnóstico de falha.

Execute `npm run prova -- copias-candidato` para reproduzir os controles
locais com Git em repositórios descartáveis. A prova não usa inferência.
