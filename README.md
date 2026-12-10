# Bara — Agente de Idiomas (servidor)

Servidor do aplicativo novo **Bara**, uma capivara professora de idiomas.
A Bara aparece grande na tela, pergunta em voz alta, ouve o usuário
responder falando (ou digitando), corrige na hora em voz alta e por
escrito, elogia os acertos e faz a próxima pergunta — igual ao agente
do vídeo que o Alex mandou, mas com mascote e nome próprios.

## O que o app faz

- **Perguntas da Bara** — ela pergunta uma palavra nos dois sentidos
  ("O que significa 'butterfly'?" / "Como se diz 'borboleta' em
  inglês?"), o usuário responde falando ou digitando. Cada acerto vale
  +10 XP e +5 moedas; rodada de 10 perguntas sempre novas, sem repetir
  até o banco acabar (24 palavras por idioma).
- **Conversa livre** — a Bara conversa com o usuário no idioma
  praticado. Com a chave do Gemini configurada, ela responde livre
  (IA); sem chave ou com erro, segue um roteiro guiado, sem travar.
- **Frases-armadilha** — repete as frases que todo mundo erra
  (beach, sheet, fine/fire, Wi-Fi...), a Bara corrige a pronúncia.
- **Contas salvas** — cadastro/login com gênero (Menino/Menina, para
  a Bara falar "menino burro" ou "menina burra" no gênero certo),
  XP, moedas, progresso e ranking salvos no servidor.
- **Bara sem filtro** — ligado, ela xinga de brincadeira quando o
  usuário erra (mais forte no 2º erro seguido); desligado, só corrige
  com carinho.
- **Regras de voz** — o microfone só abre quando ela termina de falar,
  o eco da voz dela é descartado, um erro nunca é descartado como eco,
  e ela sempre responde: se não entender, diz e pede para repetir.

## Idiomas

Inglês, espanhol, francês e italiano.

## Rodar localmente

```bash
node server.js
# abre http://localhost:3000
```

## Testar localmente

```bash
./test-local.sh
```

Testa health, cadastro, login, login errado (401), salvar progresso,
ler progresso, ranking, `/api/chat` sem chave (503) e o frontend (200).

## Publicar no Railway (quando o Alex quiser)

1. Criar um repositório no GitHub (ex.: `lexcine25/bara-server`) e
   subir estes arquivos.
2. No Railway, criar um projeto novo a partir desse repositório.
3. Adicionar um volume com mount path `/data` e a variável
   `DATA_DIR=/data` (é onde ficam as contas).
4. (Opcional, para a conversa livre com IA) criar uma chave grátis em
   https://aistudio.google.com e colocar no Railway em Variables com
   o nome `GEMINI_API_KEY`. Sem ela, a Bara conversa no modo guiado.
5. O Railway dá a URL pública; o APK pode apontar para ela e usar a
   mesma conta da web.

## Variáveis de ambiente

| Variável | Para quê |
|---|---|
| `PORT` | Porta do servidor (o Railway dá sozinho) |
| `HOST` | `0.0.0.0` no Railway |
| `DATA_DIR` | Pasta do banco (`bara.json`); no Railway, `/data` |
| `GEMINI_API_KEY` | Chave grátis do Google Gemini (conversa livre) |
| `GEMINI_MODEL` | Modelo (padrão `gemini-2.0-flash`, reserva `gemini-1.5-flash`) |

## API

- `GET /health` → `{ok:true}`
- `POST /api/register {name, email, password, gender}` → 201 `{token, user, progress}`
- `POST /api/login {email, password}` → 200 `{token, user, progress}`
- `POST /api/logout` (Bearer) → 200 `{ok:true}`
- `GET /api/me` (Bearer) → 200 `{user, progress}`
- `POST /api/progress` (Bearer) `{progress}` → 200 `{progress}`
- `GET /api/ranking` → 200 `{ranking:[{name, xp, coins, askDone, talkDone, level}]}`
- `POST /api/chat {message, lang, history?, userName?, heavy?, gender?}` → 200 `{reply_pt, reply_lang, correction}` (503 sem chave, 429 com muitas chamadas, 502 se o Google falhar)

## Segurança

- Zero dependências externas: só módulos nativos do Node (>= 18).
- Senhas com scrypt + salt (nunca em texto puro).
- A chave do Gemini só vive na variável de ambiente — nunca em
  código, log ou resposta.
- `/api/chat`: no máximo 500 caracteres por mensagem, últimas 8
  trocas de histórico e 20 chamadas por minuto por IP.
