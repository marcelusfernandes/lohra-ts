# Auditoria das dependências de desenvolvimento

Na [#1145](https://github.com/marcelusfernandes/lohra-ts/issues/1145), o `npm audit`
com desenvolvimento sinalizou três pacotes. O ajuste mudou apenas resoluções de
desenvolvimento do `package-lock.json`, preservando as faixas e o override do `package.json`.

| Pacote                            | Antes   | Versão instalada na #1145 |
| --------------------------------- | ------- | ------------------------- |
| `@isaacs/nonrecursive-glob-match` | 1.1.0   | 1.1.13                    |
| `minimatch`                       | 11.0.10 | 11.0.25                   |
| `vite`                            | 8.2.4   | 8.2.6                     |

O `minimatch` 11.0.25 exige `@isaacs/nonrecursive-glob-match` a partir de 1.1.13
e `brace-expansion` a partir de 5.1.6. O Vite 8.2.6 exige `rolldown` na faixa
`~1.2.18`, o que também atualiza os pacotes nativos por plataforma e `@oxc-project/types`.

## Como conferir

Na raiz do repositório, com Node 22, instale as dependências e compare as duas auditorias.

```sh
npm ci
npm ls vite minimatch @isaacs/nonrecursive-glob-match
npm audit --include=dev --package-lock-only --ignore-scripts
npm audit --omit=dev --package-lock-only --audit-level=high --ignore-scripts
npm run prova -- auditoria-desenvolvimento
```

Em 31/12/2026, depois do ajuste, as duas auditorias retornaram zero alertas.
O npm consulta os avisos disponíveis no momento da execução. Confira o relatório
mesmo com saída zero, pois `--audit-level=high` tolera alertas de menor gravidade
na [auditoria de produção](auditoria-producao.md).

Com as dependências instaladas, a prova verifica o lockfile sem rede. Ela aplica
os pisos da tabela também às cópias aninhadas, mantém a exigência de pelo menos
8.3.3 para a série 8.3 do Vite e confere o escopo do override de `minimatch`.
