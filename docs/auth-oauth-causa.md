# Quando o Lohra não consegue salvar o login

Se a gravação de `oauth.json` falhar, leia a primeira linha de erro e as
linhas `caused by:` seguintes. Elas identificam o destino e a causa local.
Uma recusa de privacidade do Windows pode indicar um grupo com acesso
indevido e sugerir outro local para o diretório do Lohra.

- Em `lohra auth login`, uma falha de gravação começa com
  `error: login failed:`. O comando encerra com código 1.
- Se o provedor renovar o login durante o chat e a gravação falhar, o chat
  encerra com código 2. A saída de texto e o campo `error` de `chat --json`
  trazem a cadeia de causas. O Lohra não tenta renovar de novo nesse turno.
  O valor `api_calls: 0` conta chamadas ao modelo. A renovação OAuth já
  ocorreu antes da inicialização do modelo.

## Como agir

Se a mensagem mencionar acesso indevido, siga a orientação da causa local.
Use um destino privado para `LOHRA_HOME` e confira o caminho indicado antes
de refazer o login. A proteção dos arquivos continua obrigatória. Executar o
mesmo comando no destino recusado pode repetir o erro.

Para uma falha comum de gravação, confira permissões e espaço em disco. Se o
provedor já tiver substituído o token anterior, refaça `lohra auth login`
depois de resolver a falha local. Não compartilhe códigos de autorização,
arquivos de login ou mensagens que identifiquem usuários e caminhos privados.

Se o Windows também avisar que a limpeza ficou inconclusiva, leia as duas
causas. A orientação segue a falha original. Um erro de E/S ao criar o
arquivo temporário mantém a dica sobre disco. Uma recusa de ACL mantém
a orientação de privacidade, mesmo que a limpeza apresente erro de E/S.

## Verificação

`npm run prova -- oauth-causa` simula a recusa de gravação com credenciais
fictícias e verifica os códigos de saída, a mensagem da ACL, o uso de uma
única renovação e a preservação do token anterior no cenário injetado.
A prova inclui os testes de renovação de `auth-core`, a falta de espaço em
disco, a falha de criação seguida de limpeza inconclusiva e o caso inverso
em que apenas a limpeza tem erro de E/S. A simulação não exige alterar
permissões ou credenciais de uma conta real.
