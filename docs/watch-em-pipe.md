# Watch em um pipe

No macOS, `lohra watch` encerra com código 0 quando o último leitor do
pipe ou socket ligado à saída fecha a conexão. A detecção também funciona
durante a espera por atividade, em texto e com `--json`. Um leitor
conectado pode consumir a saída no próprio ritmo.

Durante a espera, o Watch verifica a conexão no ciclo de leitura de 250 ms.
A verificação consulta o destino com uma escrita de zero bytes no macOS.
Ela não gera linhas de manutenção, eventos nem alterações no perfil. Se uma
escrita de dados estiver aguardando um leitor lento, a próxima verificação
espera essa escrita terminar. Se o leitor fechar nesse intervalo, a falha na
escrita encerra o monitor. Os demais leitores e a atividade observada
continuam.

No terminal ou ao redirecionar para um arquivo, o Watch segue até Ctrl+C ou
uma falha. Ctrl+C encerra o monitor com código 130. Em outras plataformas,
o fechamento do pipe é detectado quando há uma falha de escrita.

`npm run prova -- encerrar-watch-sem-leitor` exercita pipes e sockets reais
no Mac e simula falhas de escrita em qualquer runner.
