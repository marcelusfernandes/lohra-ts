# Auditoria das dependências de produção

A [#1141](https://github.com/marcelusfernandes/lohra-ts/issues/1141) atualizou três resoluções do
`package-lock.json` sem alterar as faixas do `package.json`. O teste local verifica os pisos de
correção em todas as cópias desses pacotes, inclusive as aninhadas.

| Pacote | Antes   | Piso na série atual | Versão instalada na #1141 | Avisos do GitHub                                                                                                                                                                                                                                                                       |
| ------ | ------- | ------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ws     | 8.23.1  | 8.23.4              | 8.23.4                    | [CVE-2026-162253](https://github.com/advisories/GHSA-rx28-c24h-x234), [CVE-2026-162252](https://github.com/advisories/GHSA-w7p6-25gg-jppr), [CVE-2026-162250](https://github.com/advisories/GHSA-8862-65x6-997w), [CVE-2026-162251](https://github.com/advisories/GHSA-25qv-j4h4-x525) |
| semver | 7.8.5   | 7.8.6               | 7.8.6                     | [CVE-2026-137201](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)                                                                                                                                                                                                                   |
| hono   | 4.13.23 | 4.13.26             | 4.13.28                   | [CVE-2026-154431](https://github.com/advisories/GHSA-fchq-xxfc-3c5m)                                                                                                                                                                                                                   |

## Como conferir

Na raiz do repositório, use o Node 22 para reproduzir a instalação e o job `audit-production`.

```sh
npm ci
npm ls --omit=dev ws semver hono
npm audit --package-lock-only --omit=dev --audit-level=high --ignore-scripts
npm run prova -- auditoria-producao
```

O npm consulta a base de avisos na hora da auditoria. O limite `high` permite que o comando
retorne zero mesmo quando há alertas de gravidade menor. Confira também se os três pacotes
saíram do relatório. Com as dependências instaladas, a prova local roda sem rede e verifica
as versões do lockfile mesmo quando o serviço de auditoria está indisponível.
