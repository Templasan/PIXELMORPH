# US-34 — Edição colaborativa: decisões

Decidido com o dono em 27/11/2026. O banco está em [`supabase/workplaces.sql`](../supabase/workplaces.sql).

## Modelo

- **Workplace**: espaço compartilhado com seus próprios projetos e arquivos. Cada usuário tem **1 ativo** e até **4 arquivados**. Pode ser membro dos workplaces de outras pessoas.
- **Membros**: até **5**, contando o dono. Papéis: `owner`, `editor`, `viewer` ("só ver": recebe os passos, não envia). O papel pode ser trocado depois pelo dono.
- **Só o dono** convida, remove membros e troca papéis.
- **Convite**: link `pixelmorph://convite/<código>`, vale **7 dias**, pode ser usado várias vezes até o dono cancelar.
- **Projetos**: os pessoais continuam como estão. Para colaborar, o usuário cria um projeto novo no workplace ou manda uma **cópia** de um projeto pessoal (o original fica).
- **Saída ou remoção**: o acesso acaba. O app oferece mover uma cópia do projeto (como estava) para os projetos pessoais.
- **Nome mostrado**: nome da conta Google; sem ele, a primeira parte do e-mail.
- **Espaço em disco**: conta no limite do dono no servidor de mídia (`MAX_USER_BYTES`).
- **Servidor de mídia**: ser membro libera os arquivos daquele workplace (além de `ALLOWED_EMAILS` para os arquivos pessoais).

## Sincronização por passos

1. Ao abrir um projeto do workplace pela primeira vez, o celular baixa a **base** (projeto + arquivos originais).
2. Depois só trafegam **passos** (o mesmo formato do desfazer dos editores). Sincronizar é baixar os passos que faltam e aplicá-los em ordem.
3. Passos que trazem mídia nova (clipe, imagem de camada, resultado de IA) enviam o arquivo **antes** de publicar o passo; o passo leva só a referência.
4. Os passos chegam ao vivo pelo Realtime do Supabase.

## Versão e conflito

- A versão de um celular é o último passo aplicado. Só edita quem está na versão do servidor e com o mesmo formato de passos (`format`); os outros sincronizam ou ficam só vendo.
- Cada passo leva o id do passo anterior. O banco aceita um só passo depois de cada passo: se dois chegarem juntos, o segundo é recusado.
- Quem foi recusado volta até a versão do servidor, aplica os passos novos e pergunta se quer reaplicar os seus em sequência.
- Passos de camadas (foto) e da linha do tempo (vídeo) guardam o estado inteiro: reaplicar substitui a edição do outro. A pergunta avisa isso. Ajustes de foto são por campo e não têm esse problema.
- **Desfazer é compartilhado**: desfaz o último passo do projeto, de quem for. Vira um passo novo, com a mesma verificação.

## Conexão

- Sem internet a edição fica **bloqueada** (só visualização).
- O app faz um **ping de tempos em tempos** (`workplace_ping`): confirma a conexão e detecta se o acesso foi removido.

## Depois (fora desta etapa)

- Compactar passos (base nova depois de muitos passos).
- Apagar arquivos do workplace no servidor de mídia quando ele for apagado.
- Notificação quando alguém editar.
- Ver cursor/seleção dos outros.
