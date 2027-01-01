# Watch em um pipe

No macOS, `lohra watch` encerra com código 0 quando o último leitor fecha
um pipe real ou um socket Unix de fluxo usado para conectar a saída de
um subprocesso. A detecção também funciona durante a espera por atividade,
em texto e com `--json`. Um leitor conectado pode consumir a saída no
próprio ritmo.

O Watch verifica a conexão no ciclo de leitura de 250 ms com uma escrita
de zero bytes. O pipe e o socket Unix de fluxo recebem apenas a saída
normal do comando. O perfil observado continua somente leitura. Se houver
uma escrita de dados aguardando um leitor lento, a próxima verificação
espera essa escrita terminar. Um fechamento durante essa espera é tratado
pelo erro da própria escrita. Os demais leitores e a atividade observada
continuam.

Com a saída ligada a TCP, o processo pode continuar ocioso após o leitor
fechar. O fechamento aparece se uma escrita de dados retornar `EPIPE`.
Sockets de datagrama seguem o comportamento padrão da saída do Node, sem
a sonda. Em outras plataformas, a detecção de fechamento também depende
de uma falha durante a escrita de dados.

No terminal ou ao redirecionar para um arquivo, o Watch segue até Ctrl+C ou
uma falha. Ctrl+C encerra o monitor com código 130.

`npm run prova -- encerrar-watch-sem-leitor` exercita pipes reais e sockets
Unix de fluxo no Mac, além de cobrir as falhas de escrita e a exclusão de
datagramas e TCP da sonda.
