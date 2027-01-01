# Changelog

## [0.9.0] - 2027-01-01

### Added

- feat(cli): identificar automaticamente cada instalação da main no Mac (#1421)
- feat(chat): interromper tentativas equivalentes no laço da conversa (#1399)
- feat(review): vincular o parecer à prova e à versão examinada (#1381)
- feat(watch): acompanhar a criação de instruções reutilizáveis do projeto (#1400)
- feat(watch): acompanhar tarefas ao vivo em outro terminal no Mac (#1397)
- feat(watch): ligar chat, delegações e fluxos ao registro de atividade (#1389)
- feat(workflow): vincular a prévia às permissões atuais da sessão (#1387)
- feat(watch): retomar a leitura por perfil sem perder transições (#1347)
- feat(workflow): explicar diferenças de plano na prévia de retomada (#1335)
- feat(chat): decidir se há evidência nova para outra proposta (#1371)
- feat(workflow): recupere a entrega dos filhos após a queda do pai (#1370)
- feat(qa): comparar o candidato com controles independentes no Mac (#1368)
- feat(qa): prepare cópias verificáveis da base e do candidato (#1276) (#1354)
- feat(workflow): confira o arquivo entregue por cada filho na tentativa correta (#1356)
- feat(estado): controle a troca do teto e consulte a ocupação do perfil (#1353)
- feat(chat): condicionar a conclusão às provas de todas as obrigações (#1352)
- feat(watch): correlacionar ações do fluxo com filhos e etapas (#1349)
- feat(chat): declare obrigações e associe provas à entrega (#1304)
- feat(capacidade): limite cada tentativa HTTP e ferramenta ativa por perfil (#1341)
- feat(watch): acompanhe chamadas ao modelo e às ferramentas no turno (#1338)
- feat(watch): preserve o início das ações em um registro limitado por perfil (#1342)
- feat(capacidade): recupere reservas com prova de término (#1339)
- feat(capacidade): reserve vagas entre processos no SQLite do perfil (#1334)
- feat(watch): observe delegações e impeça despacho após cancelamento em fila (#1332)
- feat(workflow): preservar a decisão de retomada sob posse da execução (#1324)
- feat(macos): distribua vagas do perfil entre sessões elegíveis (#1331)
- feat(watch): filtrar e identificar a atividade antes de publicá-la (#1325)
- feat(workflow): comparar decisões de retomada sem perder a identidade do plano (#1314)
- feat(chat): ative o terminal restrito por tarefa no Mac (#1307)
- feat(chat): comprove a releitura no turno original e na retomada (#1295)
- feat(terminal): supervisione grupos de comandos restritos no macOS (#1291)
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
- fix(watch): acompanhar as duas tarefas em partidas simultâneas no mesmo perfil (#1415)
- fix(transports): preservar o fim físico do HTTP na retomada e no encerramento (#1407)
- fix(watch): informar no monitor quando a fila de observação enche (#1409)
- fix(watch): mostrar a execução das consultas de estado e de modelos de workflow (#1412)
- fix(workflow): preservar as tentativas após queda na retomada (#1411)
- fix(watch): encerrar o monitor quando o consumidor fechar a saída no Mac (#1404)
- fix(workflow): preservar o progresso mais recente ao cancelar uma tarefa pausada (#1405)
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
- fix(transporte): aplicar o prazo à leitura do corpo no fetch (#1181)
- fix(transporte): informe o limite e o volume de resposta observado (#1171)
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

## [0.2.0] - 2026-12-04

### Added

- Chat and the dashboard can call MCP tools from local stdio processes and remote Streamable HTTP servers configured in the active profile's `mcp.json` (#1018).
- Set `LOHRA_OPENROUTER_TRACE=1` to group OpenRouter calls by conversation and turn. With Langfuse configured as a Broadcast destination, resuming a session adds a new trace to that session (#1023).
- The orchestrator can use `learn` to save lessons, facts and corrections in a per-session inbox. This release does not curate the notes or add them to later prompts (#1016).

### Fixed

- `lohra workflow list`, `watch`, `audit`, `notices` and `templates` now accept `--profile NAME` to read the selected profile's runs and templates (#1015).

### Documentation

- The MCP decision records explain why conflicting tool names across servers prevent the entire batch from registering. They also document string arguments and environment values for stdio and HTTP(S) URLs without embedded credentials (#1021).

## [0.1.1] - 2026-11-26

This cut follows published npm `0.1.0` (tag `v0.1.0`, merge `fe15fe0b`, PR #993). The grouped lists under Added through CI are every first-parent merge on `main` after that tag through `7e1da72b` (PR #1004). Each grouped line is the merge title, unchanged. A parenthetical number is the pull request; the issue number is added when the title did not already include it.

### Highlights

- **Onboarding (M13).** `lohra init` selects skill clients with the keyboard (#938, PR #995) and configures Claude (Anthropic API), Codex (subscription), and OpenRouter, with one explicit default (#939, PR #997).
- **Codex default model (#998, PR #1003).** On the subscription route, `chat`, `dashboard`, and `models` use the model from the user's Codex `config.toml` (active Codex profile, then top-level `model`) or, if unset, Codex's own default in `models_cache.json`. There is no hardcoded model name. If neither is present, `chat` refuses before the network and tells you to set `model`, pass `--model`, or run `codex` once.
- **Project profiles inherit the init route (#999, PR #1004).** `lohra chat --profile ts-<project>` uses `~/.lohra/auth.json` until the profile has its own. That covers an API key and a Codex CLI login (`codex login`). Lohra's own login (`lohra auth login`, `oauth.json`) is per profile and is not inherited.

### Added

- feat(init): configurar provedores e escolher o padrão explicitamente (#939) (#997)
- feat(init): selecionar clientes por teclado e instalar suas skills (#938) (#995)

### Fixed

- fix(profile): profile novo herda a rota e o consentimento do init (#999) (#1004)
- fix(chat): usar o modelo padrão do Codex em vez de gpt-5.5 fixo (#998) (#1003)

### CI

- ci(release): pina npm 11.21.2 e republica v0.1.0 por workflow_dispatch (#994)

## [0.1.0] - 2026-11-05

The registry version this cut follows is published npm `0.0.12` (2026-09-14). The grouped lists under Added through CI are every first-parent merge on `main` after that release merge (`43e8ab06`, PR #691) through `ef00bac4` (PR #992). There is no `v*` tag in the repository, so the cutoff is that merge rather than `git tag`. The in-repo `[0.0.13]` section further down was not published; its `doctor` fix is also listed here. Each grouped line is the merge title, unchanged. A parenthetical number is the pull request, and an issue number appears when the title already included one.

### Highlights

- **Skills on clients (M13), through #940.** Shipped: map global clients and export the TypeScript kit (#932, PR #936), install, update, and remove only the managed kit (#933, PR #937), and `lohra skills add` / `lohra skills remove` for Claude, Codex, OpenCode, and Pi (#934, PR #940). Not in this cut, deferred to 0.1.1: keyboard client selection in `init` (#938) and choosing the default provider explicitly in `init` (#939).
- **Windows (M25): in progress, not a support promise.** Hardening has landed and the milestone is still open. Already on `main`, among other fixes: private destinations before a write (#921), home and profile created protected (#943), private credential saves (#926) and a shorter save (#953), a pre-existing home accepted when it inherits only approved identities (#959), and private media files (#952). Validation and subprocess work remain open. macOS and Linux are the supported platforms. Full Windows support is not promised, and this cut does not make the Windows CI jobs required.
- **Workflow templates (M26).** PR #974 (epic #969) landed the four pieces together: `workflow_save` stores a run that finished `complete` (#970), `run_workflow` with `{template}` runs that ref and records the origin (#971), plan events carry the origin (#972), and `workflow_templates` plus `lohra workflow templates` show the scoreboard (#973). Docs for that library: PR #975. Saving happens when something asks `workflow_save`. Nothing promotes a template on its own, and there is no learning loop.
- **Flow-control nodes (M27).** Mechanical predicates (#977, PR #984). A model-free `callTool` goes through the leaf sandbox (#978, PR #983). `switch` picks one case by a field value (#979, PR #985). `loop` repeats until a predicate holds, with a required `max_rounds` cap of 1 to 16 (#980, PR #986). `escalate` is fail-closed: it has no default resume, and a condition that cannot be evaluated pauses for a person instead of skipping them (#981, PR #988). `call` runs `read_file` or `web_fetch` only, with a bounded timeout and retries (#982, PR #990). A node or sub-agent that names no model of its own uses the default execution tier (#987, PR #989). Docs: #991, PR #992.

### Added

- feat(workflow): nó call chama read_file ou web_fetch sem modelo, com timeout e retries limitados (#982) (#990)
- feat(workflow): tier padrão de execução para nós e sub-agentes sem modelo próprio (#989)
- feat(workflow): nó escalate pausa o run para revisão quando um predicado vale (#988)
- feat(workflow): nó loop repete um corpo até um predicado, com max_rounds obrigatório (#986)
- feat(workflow): nó switch escolhe um caso pelo valor de um campo do estado (#985)
- feat(workflow): predicados mecânicos sobre o estado e costura de estratégias fora de engine.ts (#984)
- feat(workflow): porta de chamada de tool sem modelo pelo sandbox do leaf (#978) (#983)
- feat(workflow): orquestrador guarda e reusa os workflows que constrói (#969) (#974)
- feat(cli): gerenciar skills globais por cliente com add e remove (#940)
- feat(skills): instalar atualizar e remover apenas o kit gerenciado (#937)
- feat(skills): mapear clientes globais e exportar o kit TypeScript (#936)
- feat(windows): proteger destinos privados antes de gravar (#921)
- feat(ci): selecionar rota nativa pelo diff histórico (#912)
- feat(ci): executar validação nativa positiva explícita (#911)
- feat(ci): validar manifesto nativo por árvore Git (#910)
- feat(ci): medir controle negativo nativo em red e HEAD (#905)
- feat(subprocess): preparar artefato Windows fora do deadline (#902)
- feat(subprocess): definir codec limitado do helper Windows (#901)
- feat(cron): reivindicar ocorrência atomicamente no store (#768)
- feat(cron): criar guarda transacional curta para jobs.json (#748)

### Fixed

- fix(cli): terminar depois de reportar a falha e reportá-la com o tipo (#968)
- fix(cli): mostrar recusa de gravação privada sem stack trace e com a orientação (#964) (#965)
- fix(windows): aceitar home com herança só de identidades aprovadas e orientar a recusa (#959)
- fix(media): manter arquivos de mídia privados no Windows (#918) (#952)
- fix(windows): criar home e profile já protegidos antes das credenciais (#943)
- fix(cli): conectar lohra init ao terminal interativo (#929)
- fix(onboarding): proteger .env antes de salvar no Windows (#928)
- fix(auth): salvar credenciais privadas no Windows (#926)
- fix(chat): mostrar tarefa interrompida ao retomar sessão (#924)
- fix(chat): registrar cancelamento por Ctrl+C na sessão (#922)
- fix(auth): encontrar login Codex no Windows sem HOME (#914)
- fix(hooks): negar escrita quando Git falha ao iniciar (#889)
- fix(hooks): negar operação quando a leitura do payload falha (#879)
- fix(hooks): resolver aliases Windows antes de proteger escrita (#869)
- fix(cli): compor caminho nativo do arquivo de tiers (#874)
- fix(terminal): aguardar liberação do cwd na ferramenta (#871)
- fix(terminal): isolar PTY Windows em bridge interna (#867)
- fix(chat): validar doutrina antes de abrir o estado (#855)
- fix(update): preserva causa quando subprocesso não inicia (#837)
- fix(ci): executar npm portável no controle negativo (#808)
- fix(dashboard): encerrar WebSockets ativos no shutdown (#798)
- fix(mutations): iniciar Vitest portavelmente no harness (#786)
- fix(terminal): liberar ConPTY e limitar captura no Windows (#782)
- fix(prova): executar typecheck com npm portátil (#781)
- fix(mutations): usar lançador npm portátil (#780)
- fix(dashboard): exibir diagnóstico de falha do cron (#778)
- fix(pack): validar prebuild ConPTY no Windows (#777)
- fix(terminal): preservar quoting do cmd no Windows (#776)
- fix(cron): preservar causa de falhas no diagnóstico (#774)
- fix(pack): usar lançador npm portátil no consumidor (#775)
- fix(workflow): validar contenção de caminhos Windows (#772)
- fix(prepare): diagnosticar instalação de hooks no Windows (#773)
- fix(scripts): executar npm pelo Node corrente sem shell (#771)
- fix(cron): executar apenas a ocorrência reivindicada (#770)
- fix(package): expor entrada pública do núcleo headless (#767)
- fix(prova): normalizar caminhos do relatório no Windows (#769)
- fix(windows): preservar LF no checkout (#766)
- fix(cron): integrar guarda recuperável nas operações do store (#765)
- fix(windows): permitir clone sem contorno de nome reservado (#747)
- fix(doctor): remove o check python fixo de doctor e init (#697)

### Changed

- perf(windows): salvar credenciais sem esperar 5 a 8 segundos (#953)

### Docs

- docs(workflow): documentar call, switch, loop, escalate e o tier de execução (#992)
- docs(workflow): biblioteca do orquestrador — guardar, rodar por nome e contar (#969) (#975)
- docs(windows): documente pasta preexistente que herda identidades aprovadas (#962)
- docs(adr): emendar a ADR 0006 para aceitar herança só de identidades aprovadas (#958)
- docs(windows): documente a mídia privada e o custo de ACL após #952 e #953 (#955)
- docs(windows): documente home, profile e credenciais após a #943 (#948)
- docs(cli): documentar configuração pelo terminal (#930)
- docs(windows): validar cancelamento e retomada de tarefa real (#925)
- docs(windows): registrar política aprovada de proteção de arquivos (#896)
- docs(windows): medir ownership de processos npm (#888)
- docs(windows): propor contrato de permissões para aceite (#860)
- docs(windows): deduplicar causas e vincular correções (#819)
- docs(windows): triar permissões sinais e cleanup (#807)
- docs(windows): separa falhas de serve e compactação (#805)
- docs(windows): inventaria falhas residuais por teste e Node (#803)
- docs(dashboard): explicar encerramento de WebSockets (#800)
- docs(windows): medir encerramento gracioso dos servidores (#795)
- docs(windows): isolar falhas de home na compactação (#793)
- docs(windows): identificar causa do EBUSY no SQLite (#788)
- docs(windows): consolidar evidências e plano de implementação (#716)
- docs(windows): validar workflows e durabilidade entre processos (#715)
- docs(windows): validar chat, sessões e gateway nativos (#713)
- docs(windows): investigar cron, locks e falhas do agendador (#714)
- docs(windows): medir build, testes e gates no Windows (#712)
- docs(windows): validar tarball, instalação da CLI e atualização (#711)
- docs(windows): investigar terminal, arquivos e cancelamento (#710)
- docs(windows): validar clone, instalação e ambiente nativo (#709)

### Tests

- test(windows): prenda o ramo da herança aceita no script de ACL (#960) (#963)
- test(auth): induzir falhas de persistência sem chmod no Windows (#903)
- test(sqlite): preservar causa e cleanup em falha de fixture (#796)
- test(onboarding): esperar caminho nativo de perfil (#894)
- test(dashboard): validar launcher e encerramento nativos (#893)
- test(dashboard): alinhar home da fixture de prompt (#892)
- test(terminal): usar processos controlados nas fixtures (#891)
- test(eval): restaurar cwd da fixture no Windows (#890)
- test(cli): alinhar home das fixtures doctor e providers (#887)
- test(windows): ajustar expectativas públicas de caminhos (#886)
- test(auth): alinhar home da fixture da CLI (#881)
- test(mutations): torna fixtures de subprocessos portáveis (#880)
- test(windows): corrigir expectativas de caminhos em config e contexto (#878)
- test(mutations): isolar EOL da fixture de archive (#876)
- test(prepare): comparar identidade real do hook compartilhado (#875)
- test(sqlite): fechar bancos de sessão templates e compactação (#872)
- test(workflow): alinhar home das fixtures de auditoria (#870)
- test(orchestration): fechar banco da fixture de composição (#868)
- test(dashboard): alinhar home da fixture de overlay WS (#865)
- test(windows): normalizar caminho do próprio meta-teste (#862)
- test(workflow): alinhar home das fixtures duráveis (#861)
- test(workflow): alinhar home de live tail e notices (#857)
- test(package): executar npm portável na fixture de tarball (#856)
- test(chat): alinhar home das fixtures integradas (#845)
- test(skills): validar modo executável de forma portável (#844)
- test(gateway): fechar bancos das fixtures de eventos WS (#843)
- test(process): resolver shell nas bancadas Windows (#832)
- test(gateway): fechar banco da fixture prompt.submit (#834)
- test(stub): converte URL do driver para caminho nativo (#833)
- test(gateway): fechar bancos das fixtures RPC e sockets (#831)
- test(windows): respeita caminhos e saída nativos nas expectativas (#824)
- test(workflow): fechar conexão da fixture leaf-read (#822)
- test(cli): distingue terminação de limpeza no Windows (#818)
- test(gateway): fechar conexão da fixture de sessões (#817)
- test(gateway): fechar SQLite nas fixtures WebSocket (#801)
- test(chat): isolar home dos testes de compactação no Windows (#797)
- test(windows): validar permissões com semântica nativa (#790)
- test(windows): comparar caminhos em envelopes JSON parseados (#785)
- test(pack): validar consumidor real da biblioteca (#783)

### Chore

- chore(release): v0.0.13 (#699)

### CI

- ci(hooks): liberar merge autorizado pelo owner com check informativo vermelho (#945)
- ci(windows): observar consumidor de tarball em job separado (#791)
- ci(windows): registrar gates nativos informativos em Node 20/22 (#784)

## [0.0.13] - 2026-09-15

### Fixed

- fix(doctor): remove o check python fixo de doctor e init (#697)

## [0.0.12] - 2026-09-14

### Added

- feat(gateway): frame compaction.aux_fallback na WS; overlay não persistido e limiar derivado no teste (#673)
- feat(dashboard): fia overlay de avisos e summarize no turno WS do gateway (#665)
- feat(transports): prompt caching real nas faixas stable/context e nas tools (#621)
- feat(conversation): compactação e título pelo AuxClient (#617)
- feat(context): ambiente rico no prompt com snapshot de git (#616)
- feat(orchestration): subagente com ambiente, tools e contrato de retorno (#615)
- feat(context): moldura para memória, perfil e instruções do projeto (#614)
- feat(tools): conteúdo externo é dado, não instrução (#612)
- feat(context): bloco Harness por superfície e modo de execução (#611)
- feat(context): doutrina no system prompt, núcleo curto por tier (#610)
- feat(conversation): overlay de avisos operacionais no turno, sem chamar a tool (#606)
- feat(conversation): resumo de compactação preserva pedidos verbatim (#597)

### Fixed

- fix(version): fonte única da versão lida do package.json em runtime (#693)
- fix(skills): collectSkillFiles nomeia erro de readdirSync; intervalo do catch de web_search na doc (#679)
- fix(m22): sobras F4 — ensureWithinRoots fail-closed, comentário de web_search, prova de skills e âncora da WS (#677)
- fix(m22): residual F3 — notices, rowNumber, untrusted em web_fetch, realpath (#674)
- fix(notices): list() sem sessões alheias, acked_at sem NaN e timeout reservado (#667)
- fix(conversation): sessão retomada reusa as faixas persistidas do system prompt (#660)
- fix(tools): untrusted no erro MCP, realpath e raiz da sessão em skill_view (#655)
- fix(eval): pino sem bypass por newline e LOHRA_PROFILE vazio recusado (#656)
- fix(dashboard): honra route.error igual ao chat (#630) (#638)
- fix(doctor): chat_default_provider ignora a rota e o warn ollama-sem-chave recomenda Ollama sem modelo (#634)
- fix(conversation): overlay de avisos não é persistido no histórico; kind do turno morto classificado; invariante 1 pinado; overlay em serve (#635)
- fix(doctor): só Ollama vivo — usable diz sim e chat sem --provider cai na fronteira (#632)
- fix(chat): doctor diz utilizável e chat sem --provider cai em «no provider configured» (#629)
- fix(chat): título via AuxClient roda depois de runTurn fechar o transporte — CLIENT_CLOSED engolido (#625)
- fix(compaction): resumo pelo AuxClient usa o mesmo orçamento de saída que o summarizer default (#622)
- fix(state): acked_at de aviso reconhecido lê 0 na tool e na CLI (#613)
- fix(workflow): re-collect após steer lê o tool call forçado, não a prosa; composeDispatch; toolCalls filtrado (#609)
- fix(workflow): forcedTool descartado no spawn nunca chega à folha (#601)
- fix(tools): terminal promete aprovação inexistente; negação é final (#592)
- fix(workflow): prefixo sub[ref] uniforme entre node_id de artefato e faults na chave de dedup de colisão (#552)

### Changed

- refactor(conversation): addUsage único, partialCalls no cancel e aux no erro (#658)
- refactor(prompt): exports mortos, ramo morto, REMINDER_LINE e linha de tools (#644)
- refactor(tools): regras que a dieta deixou sem destino voltam ao catálogo/skill; filesystem.ts sem cópia divergente (#626)
- refactor(tools): dieta do catálogo; manual de workflow vai para a skill (#598)

### Docs

- docs(decisions): reancorar src/skills/store.ts nas notas de skills (harness e untrusted) (#682)
- docs(tools): untrusted no erro de web_fetch, workflow_notices sem sessões, INTEGER corrompido e realpath fail-closed (#670) (#676)
- docs(m22): residual F3 — citações defasadas em compaction, supervision e prompt (#672)
- docs(notices): avisos de sessão fora do list() sem escopo; CLI de operador inclui (#652) (#668)
- docs(compaction): gateway WS recebe overlay de avisos e summarize do AuxClient (#651) (#666)
- docs(system-prompt): sessão retomada reusa as faixas persistidas (#649) (#661)
- docs(compaction): envelope de erro com aux_calls, title.failed com estágio e partialCalls no cancel (#650) (#659)
- docs(system-prompt): erro MCP marcado e raiz da sessão em skill_view (#642) (#657)
- docs(m22): corrige prosa falsa e citações datadas em docs, README e skill (#643)
- docs(readme): dashboard honra route.error como o chat (#630) (#639)
- docs: investigar abordagem e propor épicos de feedback loops (M12) (#600)
- docs(skills): use-lohra-ts substitui a skill do Python; gatilhos (#593)
- docs(m20): corrige contagem de engine.ts e âncora nested-fold-removed pós-#570 (#571)
- docs(m16): corrige quatro imprecisões da nota do abort em voo (#564)
- docs(m16): abort em voo — ADR citada em core.ts, partial em workflow-audit.md, nota de decisão e mutantes do caminho de abort (M16-S4) (#556)
- docs: instalação por pacote — tarball hoje, npm quando publicado, plataformas e updater (D5) (#550)

### Tests

- test(mutations): fatia de mutação para src/skills/** (#683)
- test(mutations): mutante do re-collect em t15 e irmão de supervision-mutants (#663)
- test(m22): pinos de tier extended, --no-tools, HEAD destacado e oráculo (#664)
- test(mutations): mutantes de doutrina, moldura, snapshot de git e resumo (#662)
- test(mutations): fatia de mutação para src/doctor/** e provider-detectado (#645)
- test(abort-em-voo): residual de M21 — partialCalls no MaxIterationsError, contra-casos pinados, mutante do fire e prosa (#627)
- test(eval): isolamento do terminal in-process, profile próprio no modo provider e parser sem oráculo vazio (#618)
- test(eval): harness de comportamento sobre o stub com dois oráculos (#595)
- test(conversation): precedência cancel × interrupt discriminante, disarm ao disparar e MaxIterationsError com partial (#561 S5) (#591)
- test(workflow): teto de cancel() com folha que nunca assenta, sonda fail-closed e 3ª forma de isAbortOf (#561 S3) (#573)
- test(transports): abort em voo — parseSse tolerante a frame parcial, forma única pré-post() e usage null sem message_start (#561 S1) (#572)
- test(media): flake em media-handlers — sufixo aleatório do mkdtemp casa a regex SECRET e redige o caminho (#566)

### Chore

- chore(processo): dogfooding disparado por substância, não por nome de arquivo (#688)
- chore(licenca): alinhar package-lock.json#license com package.json (MIT) (#686)
- chore(prompt-caching): medição real de cache_read_tokens, comentários obsoletos da #586 e asserção robusta do breakpoint (#628)
- chore: limpeza pós-M18 — comentários falsos em audit-model/cache-preview/accounting/mutations-matrix, oráculos do canário e da precedência, mutante de normalizeResumeId (#570)
- chore(deps): prebuilds Linux para node-pty (e política de rede do better-sqlite3) — instalação sem toolchain em Linux (D10) (#557)
- chore(process): hooks por prepare, guard LOHRA_SKIP_PREPARE e prefixo release/ na tabela de branches (#554)
- chore(prepare): guard por env para npm pack não instalar hooks no checkout real (D9) (#551)

### CI

- ci(controle-negativo): PR de release (release/x.y.z, só manifesto/CHANGELOG) é SKIP (#695)
- ci(release): publica no npm com provenance e cria a Release a partir da tag (#689)
- ci(controle-negativo): lefthook.yml na classe process e cabeçalho atualizado para prepare/LOHRA_SKIP_PREPARE (#565)
- ci(pack-check): remove o env do node-gyp de mutations.yml, pina ci → build → pack:check e documenta os caches offline (#562) (#563)
- ci(pack-check): job de instalação do tarball em Linux e macOS, Node 20/22 (#532) (#560)

### Other

- decisão(owner): licença de distribuição do lohra-ts (D6) (#684)

Gerado por `scripts/release.ts` (issue #531) a partir de `git log
--first-parent --merges` — sem `gh`/`gh api`, sem rede. Cada entrada é o
título da PR mergeada (o corpo do merge commit), agrupada pelo tipo do
conventional commit no título; `### Other` cobre o que não casa nenhum tipo
conhecido.

A entrada `[0.0.11]` abaixo é retroativa: reúne todo o histórico deste
repositório até aqui, porque nunca houve uma tag `v*` (`git tag` vazio antes
desta PR). Antes de cortar a próxima versão (`release/0.0.12`), o owner
precisa criar a tag `v0.0.11` sobre o merge commit desta PR — sem ela,
`npm run release` recontaria o mesmo histórico inteiro em `[0.0.12]`
(`lastReleaseTag` só filtra por `git tag --list 'v*'`; ver `docs/release.md`).

## [0.0.11] - 2026-09-12

### Added

- feat(orchestration): cancel/timeout/shutdown abortam o stream em voo; turno parcial vira interrupted{cancelled, partial} com tokens estimados (M16-S3) (#528)
- feat(workflow): contabilidade de folha parcial — partial em ChildResult/RunResult e na allow-list de leaf.failed (M16-S2) (#524)
- feat(transports): clientes streaming honram AbortSignal e entregam o delta parcial no abort (M16-S1) (#525)
- feat(workflow): resume aplica a rota sugerida pelo envelope (channel route_envelope) e grava node.rerouted por nó reescrito (M11-S2) (#486)
- feat(workflow): manifesto de artefatos por run — write_file de cada folha em artifacts[] vivo e durável, colisão de caminho como advisory (#483)
- feat(workflow): tool workflow_preview — dry-run do resume com o engine real: o que replaya, o que repaga e por quê (M11-S4) (#478)
- feat(workflow): workflow_routes.json fail-closed e suggested_route preenchido a partir do envelope do operador (M11-S1) (#479)
- feat(workflow): cache.missed com razão (never_completed | identity_changed) e carimbo identity_version na célula, marca-nunca-invalida (M11-S3) (#480)
- feat(workflow): override de rota no resume alcança sub-workflows por ref (#472)
- feat(workflow): expor pivots no envelope de run vivo (resultView), não só no durável (#470)
- feat(workflow): tool workflow_steer por node_id ou sub_id (M10-S3) (#443)
- feat(workflow): resume com override de rota que preserva células sem pino (M10-S6) (#442)
- feat(workflow): pausa por recusa de rota (auth_failed/route_fault/model_not_found) com lição estruturada (M10-S5) (#439)
- feat(orchestration): dead_turn como ErrorKind e envelope de delegate_task com kind, tokens, provedor e modelo (M10-S8) (#437)
- feat(audit): evento leaf.steered com sub_id, node_id e origem operador/engine (M10-S2) (#438)
- feat(workflow): tool workflow_leaf_read — turnos assentados de uma folha viva (M10-S4) (#432)
- feat(orchestration): identidade causal atravessa o steer, causalSnapshot e teto de steers por folha (M10-S1) (#431)
- feat(cli,workflow): SIGTERM/SIGINT gravam segment.completed {reason: signal}, distinto de cancel (M10-S7) (#433)
- feat(cli,tools): workflow_notices/workflow_notices_ack e lohra workflow notices com teste cross-process (M8-6) (#415)
- feat(workflow): AutoResumeScheduler avisa pelo notices-sink sem crescer service.ts (#413)
- feat(workflow): fault_kinds estruturado no RunResult, no rollup vivo e no durável (M8-2) (#409)
- feat(workflow): notices-sink unifica os sinks de aviso e grava em operator_notices (M8-5) (#408)
- feat(audit): allow-list de error_kind alinhada ao vocabulário ErrorKind (M8-3) (#407)
- feat(state): tabela operator_notices e NoticesRepository com append sob fence, list e ack (M8-4) (#406)
- feat(transports): vocabulário fechado ErrorKind e classificador de falhas de provedor (M8-1) (#405)
- feat(workflow): recusa do sandbox dentro da folha vira fault visível no rollup (#316)
- feat(workflow): live tail com memória limitada — ring buffer por eventos e bytes, workflow_status.live_tail e watch --events (#381)
- feat(workflow): produtores cache.* e segment.*, node.paused, e audit.gap {process_crash} na retomada de dono morto (#379)
- feat(workflow): produtores tool.* — sub_id da folha no seam do sandbox (#377)
- feat(workflow): produtores leaf.* — decorador do ChildRuntime com identidade causal (#374)
- feat(workflow): identidade causal no audit — segment_id por acquisition, persistido e publicado (#372)
- feat(workflow): sub-objeto body de gate e loop_until_dry passa a ser lido (tool_less, timeout, retries, max_iterations) (#358)
- feat(workflow): campos de spec aceitos sem efeito passam a ter efeito ou a ser recusados (#341)
- feat(workflow): checkpoint em template aninhado não colide com o do pai (#317)
- feat(workflow): parallel.retries opt-in, só para branch morta, com teto (#310)
- feat(workflow): parallel persiste sucesso parcial por branch e falha quando todas morrem (#305)
- feat(workflow): parar antes de disparar folha única que não cabe no orçamento (#300)
- feat(workflow): contador leaf_respawns no rollup (#299)
- feat(workflow): validar template aninhado e seus campos na carga do pai (#295)
- feat(conversation): compactação preflight sob trava, com latch contra compactação fútil (#284)
- feat(cli): workflow list e watch mostram o motivo da pausa e a dica de retomada (#272)
- feat(providers): resolver a janela efetiva do modelo por precedência (#270)
- feat(context): estimador de tokens do histórico com erro limitado (#267)
- feat(catalog): guardar a janela de contexto por modelo a partir do provedor (#260)
- feat(gateway): dashboard aceitar --host e --no-open para o app desktop conseguir subi-lo (#220)
- feat(mutations): mutations:all com digest determinístico (#194)
- feat(mutations): slices.json e teste que impede fatia órfã (#185)
- feat(process): provenance:check com --json e --pending-ok e causas nomeadas (#172)
- feat(process): docs/provenance.json canônico; extrator lê o JSON; verify-evidence.ts deixa de duplicar os 22 pares (#171)
- feat(claude): revisor com modo cético e passo 9a de refutação (#147)
- feat(workflow): persistir progress_json a cada nó concluído (list mostra 0/0 nodes para run morto no meio) (#133)
- feat(workflow): OrchestrationChildRuntime instala o sandbox de leaf exigido pelo caminho durável (#110)
- feat(ci): hardening dos scripts de CI — globs, causas de erro, -z, authorised sem Closes, stub em comentário (#67)
- feat(ci): controle negativo — testes do diff reprovam contra a base (#54)
- feat(ci): contratos — paths proibidos, imports proibidos, arquivo > 800 linhas (#53)
- feat(ci): escopo — diff da PR cabe nos globs de Files da issue (#52)
- feat: harness npm run prova <slug> com resumo.json (#47)
- feat(claude): agentes implementador, revisor, qa, documentador + skill worktree-segura (#39)
- feat(claude): proteção da main em quatro camadas — hooks, pre-push nativo, ruleset e guarda-main (#38)

### Fixed

- fix(workflow): dedup do advisory de colisão antes de persistir, chave ciente de sub[ref] e doc/âncoras corrigidas (#538)
- fix(workflow): workflow_preview distingue no_leaves de parallel bloqueado (#526)
- fix(audit): re-sanitização de publicAuditEvent idempotente em tamanho — página e event_markers deixam de discordar (#527)
- fix(orchestration): delegate_task normaliza resume_id null e remove a chave residual (#523)
- fix(workflow): workflow_preview classifica parallel com branches vazios em vez de unknown (#510)
- fix(workflow): colisão de artefatos uma vez por caminho através de stretches e prova com nó diferente na stretch 2 (#508)
- fix(orchestration): delegate_task trata resume_id vazio como ausência (#506)
- fix(workflow): workflow_preview usa o loader de produção, CacheLookup.miss no lugar de SQL cru e mutantes para cache-preview.ts (#497)
- fix(workflow): colisão de artefatos — dedup do fault, artifact_faults durável, colisão entre stretches e caminho normalizado (#495)
- fix(workflow): paginação do workflow_steer — guarda fail-closed, query paginada em SQL e cabeçalho de steer-tool.ts (#493)
- fix(workflow): loader de templates do operador ligado em produção e workflow_templates real (M11-S6) (#482)
- fix(workflow): leaf.steered é gravado antes de o core aceitar o steer (11 eventos para 10 enfileirados) (#469)
- fix(workflow): run_workflow aceita route.provider/model como string vazia (#468)
- fix(dashboard): --provider com assinatura ativa é descartado em silêncio e --model vai ao Codex (mesma guarda de #440) (#467)
- fix(workflow): workflow_steer resolve folhas vivas lendo só os 100 eventos mais antigos do run (#466)
- fix(workflow): teto de pivôs de rota zera quando o processo morre entre o registro e a escrita terminal (#456)
- fix(chat): --provider/--model com assinatura ativa vira 400 do Codex em vez de recusa ou override (#455)
- fix(workflow): workflow_leaf_read gasta o orçamento de chars do turno mais recente para o antigo (M10-S10) (#441)
- fix(workflow): reason signal só para run cancelado pelo sinal; trigger dispara uma vez com SIGTERM+SIGINT (M10-S9) (#436)
- fix(orchestration): forcedFallback nunca é true — preencher ou remover (M8-7) (#417)
- fix(workflow): notices-sink cai para escopo global sem ownership e nomeia audit_sink_failure (M8-8) (#414)
- fix(auth): lease do refresh fail-closed com lock ilegível, dono relê sob a lease, ramos de parada testados (#361)
- fix(audit): workflow_audit trata "" e 0 nos filtros opcionais como ausência, não como filtro (#391)
- fix(workflow): workflow_audit no mesmo turno drena o AuditTrail ou reporta pendência (#389)
- fix(audit): sink de aviso ligado em chat/dashboard, uma linha por recusa, refusals com teto (#384)
- fix(mutations): focus.test é título literal, não regex (escapar antes do -t do vitest) (#371)
- fix(workflow): valores dos knobs em sub-objetos (stages, body, synthesize, branches) validados como no nó (#363)
- fix(chat): TokenPersistError é terminal, sem segundo POST de refresh (#359)
- fix(auth): renovação do token sob lease, escrita fora do try e fatia de mutação para src/auth (#355)
- fix(workflow): chave de nodeCosts do sub-run inclui o nó chamador (irmãos com o mesmo ref colidem) (#353)
- fix(auth): CLI renova o login OAuth do Codex antes de expirar e não engole a SubscriptionError (#352)
- fix(workflow): célula de cache e nodeCosts de irmãos aninhados idênticos (agent/parallel) (#347)
- fix(workflow): guardas de respawn cobrem aninhado com pausa externa, cancel e expiração (#338)
- fix(workflow): timeout na re-coleta do laço de schema cancela a folha e entra no orçamento (#337)
- fix(workflow): runPipeline não conta respawn fantasma quando o run pausa entre tentativas (#335)
- fix(workflow): runAgent não conta respawn fantasma quando o run pausa entre tentativas (#333)
- fix(workflow): colisão de checkpoint entre irmãos aninhados é recusada (#331)
- fix(workflow): sentinela de checkpoint ambíguo nunca vira saída; textos da tool e da skill exatos (#330)
- fix(workflow): custo de folha morta por timeout entra no orçamento (#326)
- fix(workflow): célula por branch ausente no HIT do grupo vira fault, não zero silencioso (#322)
- fix(workflow): parallel.retries — sibling continua retentando após o run pausar (leaf_respawns fantasma) (#320)
- fix(conversation): contagem, busca e erro nomeado depois da compactação (#294)
- fix(workflow): cancel responde 'cancelled' com folhas ainda rodando (#289)
- fix(orchestration): consumo de tokens desconhecido é gravado como zero (#280)
- fix(catalog): cache de janelas funde por modelo, capa na leitura e documenta a escrita (#279)
- fix(workflow): leitores restantes do mapa de tiers ainda são fail-open (#268)
- fix(workflow): mapa de tiers nunca chega ao WorkflowEngine (#265)
- fix(workflow): nome de schema inexistente em body/synthesize/stages passa na carga (#262)
- fix(workflow): workflow_tiers.json inválido vira mapa vazio em silêncio (#256)
- fix(workflow): schema em forma de texto passa na validação e é ignorado na execução (#253)
- fix(dashboard): runDashboard lê parsed.options em vez de argv cru (#224)
- fix(dashboard): token vazio em LOHRA_DASHBOARD_SESSION_TOKEN recusado na partida (bind não-loopback) (#223)
- fix(pack-check): PACK_CHAT_MISMATCH por comparar JSON com espaços contra serialização compacta (#219)
- fix(mutations): mutations:all nomeia a fatia em timeout/sinal e trata exit≠0 com relatório limpo como fault (#200)
- fix(mutations): harness lê o relatório do vitest de arquivo, não de /dev/stdout (Actions: ENXIO) (#199)
- fix(workflow): sink de aviso do WorkflowRepository é no-op em produção (STALE_FENCE_WRITE descartado) (#139)
- fix(workflow): WorkflowService.shutdown() antes de connection.close() e decisão sobre o ramo efêmero (#120)
- fix(workflow): injetar OwnershipStore e AuditTrail nos composition roots de chat e dashboard (#115)

### Changed

- perf(state): AuditRepository.query deixa de decodificar o run inteiro por página (snapshotRows) e limpa o ponteiro para matches() (#507)
- refactor(workflow): membro opcional tipado steerOutcome no lugar dos casts de void em steer (#471)
- refactor(cli): dica de run órfão única entre comando e tool (#301)
- refactor(test): migrar para tests/ o que só scripts/parity prende (classe B: helpers, stub, fixtures) (#202)
- refactor: residuais finais da fase 2 — pythonInt em limits, pythonFloatStr no cron, JSONDecodeError no doctor (#98)
- refactor(cli): mensagens de erro e help próprias — sair da emulação do argparse (#92)
- refactor: nomes e textos residuais com python em media, wizard e doctor (fora do Files da #75) (#96)
- refactor: renomear python-truthy e PythonNumberKind e tirar python3 da dica de tiers (#90)
- refactor: citação JSON nos três sítios residuais (timeout, credenciais, stream) fora do Files da #72 (#88)
- refactor(serialization): substituir pythonJsonDumps* por JSON.stringify e remover python-json.ts (#87)
- refactor(serialization): substituir pythonRepr por citação JSON e remover python-repr.ts (#85)
- refactor(server): 422 no envelope de erro OpenAI e remoção de /docs e /redoc (#81)
- refactor(serialization): extrair fidelidade numérica de python-json.ts para json-numbers.ts (#76)

### Docs

- docs(milestone-18): corrige contradições e refs de linha pós-revisão de M17 (#542)
- docs: pós-merge M15 — colisão de artefatos, preview e citações de linha (#505)
- docs(skill): workflow-authoring com o contrato real de workflow_templates e as capacidades de M11 (preview, envelope, artefatos) (#494)
- docs(adr): 0005 — abort de stream em voo (aceita) (#491)
- docs(m11): fecha a documentação da milestone 11 (rotas, cache e artefatos) (#489)
- docs(m14): atualiza pivô de rota e leaf.steered pós-M14 (#473)
- docs(m10): fecha a documentação da milestone M10 "Supervisão em voo" (#453)
- docs(m8): vocabulário de falhas, operator_notices e forcing_fallbacks (#430)
- docs(audit): integrity.pending — descrição da tool e doc agora concordam (#404)
- docs(tool): descrição de integrity.pending em workflow_audit diz «deste run»; é do processo (#395)
- docs(audit): emendas finais da M7 (pending, attempt, cancelled, allow-list) (#393)
- docs(audit): página do ledger por nó (M7) (#387)
- docs(workflow): rename_hint documentado em workflow_status e no CHECKPOINT_HINT (#350)
- docs(skill): workflow-authoring reflete os campos de nó após #238/#242/#243 (#344)
- docs(mutations): forma dos srcGlobs e sétimo runner no guard (#298)
- docs: sincroniza docs de janela de contexto e comentário de prova com #284/#289 (#291)
- docs: convenção de notas de decisão em docs/decisions/ (#278)
- docs: explorar instalação de skills nos harnesses pelo init e atualização pelo update (#274)
- docs(workflow): fan-out sobre diretório compartilhado — decisão escrita e teste de contenção (#271)
- docs: schema de nó de workflow aceita nome-string, skill desatualizada (#263)
- docs(adr): emendas datadas — ADR 0004 item 7 e nota de worktree, ADR 0003 Context (#228)
- docs: limpar parity-validation.md, gate-decision-t22.md, CLAUDE.md/AGENTS.md e .gitignore após a remoção do harness (#218)
- docs(mutations): mutation-testing.md após #195 — srcGlobs literal, descoberta por conteúdo, contagem por catálogo (#210)
- docs(processo): passo 11 e agente qa citam mutations:all e mutations.yml (#203)
- docs(mutations): mutation-testing.md após #191/#196/#156 — outputFile, MUTATION_ALL_*, mutations.yml em main (#205)
- docs(mutations): docs/mutation-testing.md — mecânicas, como adicionar mutante, contagem real (#198)
- docs(regression): inventário A/B/C/D das 23 lanes de scripts/parity (#187)
- docs(provenance): docs/provenance.md — invariante, formato do JSON, flags, por que só merge commit (#180)
- docs(readme): descrever o lohra-ts como runtime independente, não como port validado contra oracle (#40)
- docs(process): ADR 0004 trabalho autônomo — merge pelo orquestrador com CI verde + review:approved (#37)

### Tests

- test(workflow): oráculos ausentes de M15 — disjunto do pagedSubIds, envelope pending, flush nos negativos de steered, cobertura do audit-repository e mutante de estimated_tokens_to_repay (#509)
- test(workflow): remove forcedFallback residual dos dois fixtures fora dos Files de #419 (#504)
- test(workflow): oráculos ausentes de M14 — site vivo do override, flush nos negativos de leaf.steered, runner supervision no guard (#488)
- test(state): prova de migração real para cada entrada de addedColumns (banco criado sem a coluna) (#487)
- test(mutations): fatia/mutantes dedicados para o código novo de M10 (steer, leaf_read, route-faults, route-override, dead_turn) (#474)
- test(workflow): oráculos para os guards de route-faults.ts e causa no warn de append (#454)
- test(mutations): mutante da guarda de quota na fatia workflow-executor e prior_fault_kinds tipado (M8-11) (#420)
- test(workflow): guarda de quota em fault_kinds pinada, releitura filtrada por isErrorKind (#416)
- test(mutations): lacunas do veredito da PR #382 — FIFO do ring, wait:false, cursor do watch, allow-list (#392)
- test(workflow): produtores tool.* — volume, shutdown-flush, erro de tool, settle real, cancel com dispatch pendente (#385)
- test(mutations): fatia workflow-audit-live estendida aos produtores e ao live tail (#382)
- test: protege-main.test.ts estoura timeout de 5 s sob carga no CI (checks (22)) (#376)
- test(workflow): expiração entre tentativas de pipeline sem relógio real (#340)
- test(ci): pina pipefail e tee do passo mutate no teste de forma de mutations.yml (#327)
- test: extrair waitUntilBound para tests/helpers e corrigir comentários mortos de #307 (#312)
- test: esperas de relógio restantes e dois testes intermitentes sob carga (#309)
- test(mutations): caracterizar e corrigir teste intermitente de prepareArchiveSandbox sob carga (#306)
- test(dashboard): caracterizar e corrigir teste intermitente de dashboard-host (#303)
- test(mutations): fatia de mutação para compactação, estimador e janela de contexto (#296)
- test(workflow): veredito de completude e resposta de checkpoint iguais através de um resume (#292)
- test(workflow): pinar a média por folha com orçamento semeado no resume (#288)
- test(mutations): mutante na fronteira da sugestão de nome de tier (#286)
- test(workflow): mudar a política do operador entre run e resume não invalida células (#282)
- test(workflow): pinos de fronteira da sugestão de tier e ordem erro-antes-da-rede (#281)
- test(mutations): mutantes para a fiação de tiers no WorkflowEngine (#273)
- test(workflow): agregação do parallel preserva null posicional e grupo todo morto conta como null (#266)
- test(state): pinar busy_timeout do SQLite e detectar BUSY por código, não por texto (#254)
- test(prova): pino que toda prova/*.ts declara só arquivos de teste existentes (#215)
- test(mutations): pinos slices.json ⊇ edits[].file, descoberta de catálogo por conteúdo, contagem por catálogo (#206)
- test(parity): remover o adapter Python de tests/parity (bounds, harness, process, socket-sentinel) (#192)
- test(docs): aposentar tests/t22-docs.test.ts como asserção de prosa do README (#184)
- test(provenance): check-ancestry contra repositório git temporário — uma causa por caso (#179)
- test(workflow): prender o formato do aviso de productionWarningSink (mutação sobrevivente do qa da PR #139) (#145)
- test(prova-run): último teste de npm test que spawna pelo wrapper tsx (#144)
- test(workflow): prender o predicado e o tainted da escrita intermediária de progresso (sobreviventes do qa da PR #133) (#141)
- test(ci): helpers de teste ainda spawnam pelo wrapper tsx/dist/cli.mjs (handshake de sinal, processo extra) (#140)
- test(workflow): prender shutdown() no dashboard e pôr o teto de runShutdown no catálogo de mutação (#136)
- test(gateway): launch-candidate sai 130 pelo handshake de sinal do wrapper tsx sob carga (#134)
- test: flakes sob carga em gateway/launch-candidate (exit 130) e media-persistence (timeout 20s) (#131)
- test(workflow): prender o teto de shutdown() e a chamada nos roots (mutações sobreviventes do qa da PR #120) (#127)
- test(ci): flake intermitente em ci-controle-negativo-integracao dentro da suíte completa (#126)
- test(workflow): prova cross-process de list/watch/audit/resume (#103) (#124)
- test(orchestration): prender a aplicação de wrapDispatch em child-runner (mutação sobrevivente do qa da PR #110) (#118)
- test(prova-run): timeout de 5s default reprova sob carga em npm test repetido (#113)
- test(closeout): stub-driver colide na porta fixa 11434 sob vitest paralelo (#106)
- test(parity): npm test falha sem build prévio — responses-profile importa dist/ (#105)

### Chore

- chore(package): metadados de publicação, files conferido e postinstall → prepare (D1) (#541)
- chore(audit): allow-list sem entradas sem produtor — remover node.started/completed/failed/output (#388)
- chore(config): .gitignore, .prettierignore, eslint.config.js e skill worktree-segura sem o harness de paridade (#217)
- chore: remover parity:_/probe:_/smoke:* do package.json e apagar scripts/parity (#212)
- chore(mutations): runners não executam main() no import; catálogo do workflow-executor extraído (achado da #154) (#193)
- chore(mutations): triagem do catálogo de closeout — 8 mutantes de src/ migram, 27 aposentados com registro (passo 0f, libera o #8) (#183)
- chore(mutations): zerar literais de paridade/oráculo e shebangs em scripts/mutations/** (pino de diretório) (#182)
- chore(mutations): migrar mutations:t21 (20 mutantes de mídia) para o formato comum (passo 0d) (#176)
- chore(mutations): migrar mutations:t15 e mutations:t16 (91 mutantes) para scripts/mutations (passo 0b) (#175)
- chore(mutations): migrar mutations:t17 (32 mutantes) e apagar o ORACLE_SHA hardcoded (passo 0c) (#174)
- chore(mutations): parity:t20:mutations vira mutations:t20 com oráculo de teste, sem oracle Python (passo 0e) (#173)
- chore(mutations): harness comum e tipo Mutant em scripts/mutations (passo 0a do #13) (#170)
- chore(process): residuais das revisões das PRs #82 e #83 (#100)
- chore(tooling): doutor compara o pre-push, textos do lefthook e mutations em worktree (#89)
- chore(skills): secao() do open-pr.sh inteira, testes das skills e regras atualizadas (#83)
- chore(hooks): prefixos com valor colado, seam de argumentos e README dos hooks (#82)
- chore(dev): lefthook pre-commit e npm run doutor (#68)
- chore(process): ruleset.sh com os seis contextos required (aplicar é gate humano) (#65)
- chore(process): bancada vitest de protege-main/protege-escrita, waiver docs no merge, raiz por settings.json (#66)
- chore(process): convenção do stub no test(red), lista única de gates, docs de hooks/skills/templates (#64)
- chore: stop-gate.sh (tsc + prova do slug) substitui tsc-check.sh (#46)
- chore: seções Proof e Files nos templates de issue e PR (#45)
- chore: setup do processo independente — .claude/, CI, ADR 0003, pipeline de issue/PR (#30)

### CI

- ci(mutations): plan seleciona a fatia quando o diff edita um focusFiles, não só srcGlobs (#522)
- ci(controle-negativo): markdown de skill em assets/skills conta como classe docs (#346)
- ci(mutations): inclui o diretório-ponto no upload do artifact da fatia (#328)
- ci(mutations): jobs mutate anexam a evidência da fatia como artifact (#324)
- ci(mutations): job-resumo mutations, sem filtro de paths, ruleset com sete checks (#227)
- ci(guarda-main): confirma merge commit pela PR e tenta o índice três vezes antes de abrir issue human (#211)
- ci(mutations): workflow mutations.yml filtrado por path via slices.json (#188)
- ci(provenance): push estrito, PR com --pending-ok e --json no step summary (#177)
- ci(controle-negativo): overlay copia todo tests/**+prova/** (helpers fora do overlay degradam para structural-red) (#130)
- ci(controle-negativo): fechar as lacunas do SKIP só-de-teste (fixture, deleção, teste inteiramente novo) (#119)
- ci(controle-negativo): SKIP explícito para diff só de tests/**+prova/** (base+overlay ≡ head) (#116)
- ci: rodar test antes de build no job checks (#109)
- ci(contratos): exceção @generated na regra arquivo-grande (#104)
- ci(contratos): arquivo-grande compara com a base — só reprova arquivo novo ou que cresceu (#95)
- ci: stub só em código no controle-negativo e summary unificado com contratos (#84)
- ci: jobs controle-negativo, escopo e contratos no ci.yml + README + evidência (#55)

### Other

- decisão(ADR 0003): remover forced_fallback do envelope de delegate_task/collect_session — sempre false, sem produtor (M8-12) (#496)
- merge: integrate approved T21 media tools head for T22 closeout
- merge: integrate approved T20 web tools head for T22 closeout
- merge: integrate approved T19 MCP and T13 orchestration heads for T22 closeout
- merge: integrate approved T18 cron head for T22 closeout
- merge: integrate approved T12 gateway head for T22 closeout
- merge: integrate approved T17 head for T22 closeout
