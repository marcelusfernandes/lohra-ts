# Abertura do Watch

`lohra watch` começa a ler a atividade do perfil local com a implementação do próprio monitor. A CLI encaminha esse comando antes de carregar as implementações de chat, dashboard e servidor. A mesma rota atende texto, JSON, ajuda e chamadas a `runCli` ou `runCliOutcome` por importação. O filtro usa o UUID público da sessão e Ctrl+C encerra o leitor com código 130.

```sh
lohra watch --profile trabalho
lohra watch --profile trabalho --session 'UUID-PÚBLICO' --json
```

Uma abertura pode exibir eventos retidos que ocorreram antes de o monitor iniciar. Use `lohra workflow watch RUN_ID --events` para acompanhar a auditoria de um workflow pelo identificador de execução.

## Prova local

```sh
npm run prova -- abertura-do-watch
```

A prova inspeciona os módulos carregados em um processo novo. Ela também abre um leitor geral e outro filtrado quando dois chats estão ativos em um perfil descartável. Um provedor HTTP local mantém as tarefas em andamento até a abertura do leitor filtrado. A prova compara a sequência de eventos com o estado persistido e confere a atividade de ferramentas, o consumo e o encerramento dos chats com e sem leitores. O provedor controla as respostas e a contagem de tokens do ensaio.

## Comparação no macOS

Use o binário de cada versão com o mesmo perfil e filtro, partindo de um histórico local retido. Lance um processo novo por abertura e alterne qual versão abre primeiro em cada par. Faça pelo menos dez pares. Registre a versão do Node, a arquitetura e a carga do Mac. Confira os eventos em ordem e encerre cada leitor com Ctrl+C. Esse ensaio pode reaproveitar o histórico existente.

- Meça do lançamento à primeira linha com `type: "event"`. Reporte as amostras, a mediana e o p95 por versão.
- Em um ensaio com duas tarefas ativas, abra outro leitor depois do início e passe o UUID de uma sessão. Meça de `occurredAtMs` até a leitura no terminal para eventos ocorridos a partir do lançamento do leitor. Informe quantos eventos entraram na medida e compare o p95 com a meta de um segundo da #1293.
- Confira se cada tarefa termina normalmente, se os eventos do leitor filtrado pertencem à sessão pedida e se os chats geram apenas suas próprias chamadas de modelo e de ferramentas. Repita com o binário instalado do pacote candidato.

A medição com histórico retido inclui o tempo de abertura do processo e a primeira leitura do banco. A medição ao vivo inclui a espera entre as leituras e a carga concorrente do Mac. Reporte os dois tempos separadamente, com as condições do ensaio.
