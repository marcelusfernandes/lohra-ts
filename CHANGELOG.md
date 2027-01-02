# Changelog

## [0.9.0] - 2027-01-01

### Added

- feat(cli): identificar automaticamente cada instalação da main no Mac (#1421)
- feat(chat): interromper tentativas equivalentes no laço da conversa (#1399)
- feat(review): vincular o parecer à prova e à versão examinada (#1381)
- feat(watch): acompanhar a criação de instruções reutilizáveis do projeto (#1400) · feat(watch): acompanhar tarefas ao vivo em outro terminal no Mac (#1397)
- feat(watch): ligar chat, delegações e fluxos ao registro de atividade (#1389) · feat(watch): correlacionar ações do fluxo com filhos e etapas (#1349)
- feat(workflow): vincular a prévia às permissões atuais da sessão (#1387) · feat(workflow): explicar diferenças de plano na prévia de retomada (#1335)
- feat(watch): retomar a leitura por perfil sem perder transições (#1347) · feat(watch): preserve o início das ações em um registro limitado por perfil (#1342)
- feat(chat): decidir se há evidência nova para outra proposta (#1371)
- feat(workflow): recupere a entrega dos filhos após a queda do pai (#1370) · feat(workflow): confira o arquivo entregue por cada filho na tentativa correta (#1356)
- feat(qa): comparar o candidato com controles independentes no Mac (#1368)
- feat(qa): prepare cópias verificáveis da base e do candidato (#1276) (#1354)
- feat(estado): controle a troca do teto e consulte a ocupação do perfil (#1353)
- feat(chat): condicionar a conclusão às provas de todas as obrigações (#1352) · feat(chat): declare obrigações e associe provas à entrega (#1304)
- feat(capacidade): limite cada tentativa HTTP e ferramenta ativa por perfil (#1341)
- feat(watch): acompanhe chamadas ao modelo e às ferramentas no turno (#1338) · feat(watch): filtrar e identificar a atividade antes de publicá-la (#1325)
- feat(capacidade): recupere reservas com prova de término (#1339) · feat(capacidade): reserve vagas entre processos no SQLite do perfil (#1334)
- feat(watch): observe delegações e impeça despacho após cancelamento em fila (#1332)
- feat(workflow): preservar a decisão de retomada sob posse da execução (#1324) · feat(workflow): comparar decisões de retomada sem perder a identidade do plano (#1314)
- feat(macos): distribua vagas do perfil entre sessões elegíveis (#1331)
- feat(chat): ative o terminal restrito por tarefa no Mac (#1307) · feat(terminal): supervisione grupos de comandos restritos no macOS (#1291)
- feat(chat): comprove a releitura no turno original e na retomada (#1295)
- feat(macos): restringir escrita, rede e ambiente do comando local (#1278)
- feat(chat): guardar o pedido antes do despacho da escrita (#1268)
- feat(state): vincular intenção privada à reserva da sessão (#1264)
- feat(chat): exigir evidência de teste no código entregue (#1253)
- feat(doctor): localize chats com efeitos pendentes após uma queda (#1201)
- feat(chat): expor verificação e falhas observadas no chat comum (#1200)
- feat(chat): valide a entrega do arquivo e permita correção no mesmo turno (#1194)
- feat(chat): impeça repetição de efeitos incertos na retomada (#1182)
- feat(workflow): ensinar o agente a exigir a prova de cálculos (#1189)
- feat(workflow): conferir resultados com cálculos sobre as entradas (#1180)
- feat(workflow): oriente a seleção de revisões na abertura da sessão (#1125)
- feat(workflow): recomendar revisão ativa e mostrar o estado no placar (#1124)
- feat(workflow): promover e rebaixar revisões por entregas consecutivas (#1122)
- feat(workflow): separar entrega validada do estado de execução no placar (#1108)

### Fixed

- Atualizamos `better-sqlite3` para `12.11.1` para instalar o binário pré-compilado no Node 24 em macOS e Linux (#1000).
- fix(watch): acompanhar as duas tarefas em partidas simultâneas no mesmo perfil (#1415) · fix(watch): informar no monitor quando a fila de observação enche (#1409)
- fix(transports): preservar o fim físico do HTTP na retomada e no encerramento (#1407)
- fix(watch): mostrar a execução das consultas de estado e de modelos de workflow (#1412)
- fix(workflow): preservar as tentativas após queda na retomada (#1411) · fix(workflow): preservar o progresso mais recente ao cancelar uma tarefa pausada (#1405)
- fix(watch): encerrar o monitor quando o consumidor fechar a saída no Mac (#1404)
- fix(cli): conclua a limpeza do chat e do dashboard após falhas (#1340)
- fix(release): mover [Unreleased] para a versão nova no CHANGELOG (#1239)
- fix(chat): contabilize o uso medido nas recusas de aceite (#1313)
- fix(chat): impedir continuação sem pedido após queda antes da escrita (#1372)
- fix(chat): impeça efeitos de respostas recusadas (#1367)
- fix(responses): impedir despacho duplicado em um lote concluído (#1252)
- fix(orchestration): preserve a incerteza do uso acumulado do filho (#1357)
- fix(orquestração): encerre a tentativa quando o executor falhar (#1336)
- fix(terminal): confirme o fim do grupo após EPERM no Mac (#1300)
- fix(chat): recupere o pedido original uma vez na continuação segura (#1290)
- fix(doctor): explicar a divergência da assinatura na direção correta (#1272)
- fix(anthropic): recuse escolha de ferramenta e temperatura incompatíveis antes do envio (#1273)
- fix(workflow): preserve o custo ausente no replay do cache (#1266)
- fix(chat): preserve o pedido após faltar a entrega verificada (#1259)
- fix(eval): semear sessão e janela também com --provider (#1236)
- fix(hooks): normalizar o endpoint antes da regra de merge pela API (#1212)
- fix(responses): impedir despacho e sucesso em fluxo incompleto (#1188)
- fix(hooks): ler checks por REST e vigiar o merge feito pela API (#1208)
- fix(state): devolver contagens de sessão serializáveis na retomada (#1197)
- fix(terminal): impedir saída zero quando o PTY morre por sinal (#1192)
- fix(transporte): aplicar o prazo à leitura do corpo no fetch (#1181) · fix(transporte): informe o limite e o volume de resposta observado (#1171)
- fix(auth): mostre a causa da falha ao salvar o login e renovar a assinatura (#1169)
- fix(deps): instale o SQLite no Node 24 sem compilação local (#1167)
- fix(doctor): indique a skill gerenciada por cliente detectado (#1166)
- fix(chat): respeite a pasta fornecida nas leituras e escritas relativas (#1164)
- fix(init): oriente a renovação do login expirado pelo Codex (#1165)
- fix(deps): corrigir alertas de desenvolvimento no lockfile (#1155)
- fix(doctor): valide o modelo do Codex no init e no diagnóstico (#1142)
- fix(chat): avise sobre efeitos parciais ao retomar a sessão (#1162)
- fix(terminal): preserve o diretório absoluto do PTY POSIX (#1160)
- fix(openai): use GPT-6 Luna na reserva e no ciclo de ferramentas (#1159)
- fix(chat): preserve efeitos e consumo ao cancelar a chamada em voo (#1161)
- fix(terminal): preserve heredoc e comentário sem quebra final no POSIX (#1140)
- fix(chat): preserve ferramentas e consumo quando o provedor falha (#1143)
- fix(providers): atualize modelos de reserva e janelas de contexto (#1154)
- fix(deps): resolver alertas de produção de ws, semver e hono (#1146)
- fix(terminal): preservar a busca padrão POSIX quando PATH está ausente (#1136)
- fix(terminal): resolva o shell POSIX relativo no cwd do filho (#1135)
- fix(terminal): shell ausente no macOS falha sem causa (#1129)
- fix(cli): identificar gasto pendente em workflow list e watch (#1123)
- fix(workflow): persistir o plano e o progresso durante a execução (#1118)
- fix(windows): preservar acentos na saída da ferramenta terminal (#1121)
- fix(cli): exibir em workflow list um ID utilizável em audit (#1120)
- fix(state): contabilizar chamadas de ferramentas na sessão persistida (#1117)
- fix(workflow): conferir contratos de entrada e entrega antes de complete (#1109)
- fix(workflow): recusar exemplos em prosa como saída estruturada (#1110)

### Changed

- perf(cli): reduzir o tempo de abertura do Watch durante uma tarefa (#1403)
- refactor(review): compartilhar o comparador de candidatas com o produto instalado (#1376)

### Docs

- docs(workflow): registrar o alcance da proteção de conteúdo da internet (#1391)
- docs(processo): agentes e worktree-segura que funcionam em qualquer sessão (#1231)
- docs: corrigir os docs de prompt, contexto e chat (#1235)
- docs: citar no README a verificação de entrega e a retomada do chat (#1234)
- docs: corrigir os docs de workflow, avisos e estado (#1233)
- docs: corrigir o passo a passo de release e de mutation testing (#1232)
- docs: marcar decisões superadas que ainda se leem como vigentes (#1225)
- docs: mapa do código, protocolo de eventos e gates reais no CLAUDE.md (#1224)
- docs(terminal): explique como medir a consulta de atualização do npm (#1163)
- docs(workflow): explique a seleção e o acompanhamento de revisões (#1126)
- docs(workflow): explicar contratos de entrega e placar por revisão (#1111)

### Tests

- test(watch): reunir as verificações do monitor no comando de aceite (#1422)
- test(cron): separar o prazo da guarda da partida dos processos (#1299)
- test(macos): meça os subprocessos do Node sob supervisão local (#1294)
- test(mutations): aguarde a saída do filho antes da limpeza no POSIX (#1285)
- test(eval): confira a entrega e contabilize tentativas no Mac (#1265)
- test(eval): confirme a assinatura Codex antes da coleta no Mac (#1258)
- test(windows): isolar timeouts intermitentes de retomada, cron e migrações (#1193)
- test(transporte): distinguir inatividade e prazo total no fluxo de eventos (#1187)
- test(hooks): isole a entrada nos casos de falha do leitor (#1170)
- test(terminal): validar shell ausente também no Windows (#1134)
- test(macos): resolva o tmpdir simbólico nos testes de caminho (#1130)

### Chore

- chore(skills): criar issue e PR por REST nas sessões sem GraphQL (#1213)

### CI

- ci: reavalie só o escopo quando o corpo da PR muda (#1205) (#1215)
- ci: rodar a suíte de testes no macOS em toda PR (#1209)
- ci: rodar os jobs Windows só sob demanda, fora das PRs (#1204)

## [0.3.0] - 2026-12-07

### Added

- feat(learn): incorporar notas revisáveis às próximas sessões (#1094)
- feat(workflow): registrar origem da revisão e inferir inputs no salvamento (#1092)
- feat(learn): persistir notas do perfil e registrar retiradas (#1089)
- feat(workflow): separar o placar por hash sem perder totais por ref (#1090)
- feat(langfuse): correlacione as gerações dos filhos ao turno raiz do OpenRouter (#1059)
- feat(tiers): exibir a proposta e gravar após confirmação no CLI (#1053)
- feat(tiers): selecionar modelos por nível no catálogo do provedor (#1052)
- feat(providers): configure o modelo padrão por provedor (#1036)
- feat(chat): leia .langfuse.env na base do Lohra (#1035)
- feat(tracing): registre spans MCP no trace do turno no Langfuse (#1031)

### Fixed

- fix(folhas): alinhe catálogo e prompt à restrição de terminal (#1099)
- fix(workflow): respeite tool_less nas execuções e retentativas (#1098)
- fix(openrouter): identificar recusas de escolha de ferramenta (#1095)
- fix(sandbox): recusar terminal sem confinamento nas folhas restritas (#1087)
- fix(folhas): distinguir truncamento de resposta vazia no runner (#1091)
- fix(workflow): preservar diagnóstico útil ao resumir erros de folhas (#1086)
- fix(folhas): restringir catálogo e despacho de ferramentas no runner (#1088)
- fix(context): ignore o .claude pessoal na descoberta da raiz (#1072)
- fix(deps): corrija os alertas nas dependências de desenvolvimento (#1070)
- fix(deps): corrigir vulnerabilidades de cross-spawn e ws no lockfile (#1065)
- fix(chat): sinalize respostas truncadas sem descartar o turno (#1030)

### Changed

- perf(context): limite o contexto de resultados MCP sem alterar o histórico (#1029)

### Docs

- docs(workflow): exigir conferência do resultado além de complete (#1101)
- docs(skills): oriente a passar revises ao salvar uma edição adaptada (#1096)
- docs(langfuse): explique a conferência de gerações dos filhos (#1060)
- docs(processo): remover checks (20) das regras de orquestração e do README dos hooks (#1064)
- docs(tiers): documenta a escolha de modelos por função no workflow (#1055)
- docs: explique como manter modelos por provedor e a configuração do Langfuse (#1037)
- docs(chat): explique os limites de resposta, o contexto MCP e os spans no Langfuse (#1032)

### Tests

- test(workflow): cubra recusa de revisão estruturada por HTTP 400 (#1100)
- test(workflow): cubra auditoria, cache e custo de folhas truncadas (#1093)
- test(windows): isole as fixtures de autenticação e corrija a descoberta de skills (#1073)

### Chore

- chore(ci): suportar somente Node 22 e subir engines para >=22 (#1056)

### CI

- ci: informar alertas das dependências de desenvolvimento (#1069)
- ci: auditar vulnerabilidades altas e críticas nas dependências de produção (#1066)

## [Versões anteriores](docs/historico-versoes.md)
