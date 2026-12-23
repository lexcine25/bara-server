/**
 * Bara — backend único para web e APK (conta única).
 *
 * Zero dependências externas: só módulos nativos do Node (>= 18).
 * - POST /api/register {name, email, password, gender} -> 201 {token, user}
 *   gender: "male" (menino) ou "female" (menina) — a Bara fala com a
 *   pessoa no gênero certo. O formulário exige, mas o servidor aceita
 *   ausente (null) para não quebrar clientes antigos.
 * - POST /api/login    {email, password}        -> 200 {token, user}
 * - POST /api/logout   (Bearer)                 -> 200 {ok:true}
 * - GET  /api/me       (Bearer)                 -> 200 {user, progress}
 * - POST /api/progress (Bearer) {progress}      -> 200 {progress}
 * - GET  /api/ranking                           -> 200 {ranking:[{name,xp,level}]}
 * - POST /api/chat     {message, lang, nivel?, nivelMatematica?, history?, userName?, heavy?}
 *                                              -> 200 {reply_pt, reply_lang, correction}
 *   (IA da Bara via Google Gemini, chave em GEMINI_API_KEY. Sem chave
 *    devolve 503 e o app continua no modo guiado, sem travar.)
 * - GET  /health                                -> 200 {ok:true}
 *
 * Senhas: scrypt com salt aleatório (nunca em texto puro).
 * Sessão: token aleatório de 32 bytes, válido por 30 dias.
 * Banco: arquivo JSON em ./data/bara.json, salvo com escrita atómica
 * (ficheiro temporário + rename) e fila de escritas sequencial.
 * O frontend (public/index.html) é servido na mesma origem, por isso
 * o APK pode apontar para a URL publicada e usar a MESMA conta da web.
 */
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const tls = require("tls");
const net = require("net");

const PORT = parseInt(process.env.PORT || "3000", 10);
const HOST = process.env.HOST || "0.0.0.0";
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "bara.json");
const PUBLIC_DIR = path.join(__dirname, "public");
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias

// ---------- IA da Bara (Google Gemini) ----------
// Chave NUNCA em código, log ou resposta: só na variável de ambiente
// GEMINI_API_KEY (no Railway: Variables). Sem ela, /api/chat devolve
// 503 e o app continua no modo guiado.
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
// Cadeia de modelos tentados em ordem. Os modelos antigos (2.0/1.5-flash
// e 2.5-flash / 2.5-flash-lite) deixaram de existir no endpoint v1beta do
// Google — o erro deles no Railway diz para usar gemini-3.5-flash-lite e
// gemini-3.8-flash. GEMINI_MODEL (variável de ambiente) entra no início
// da cadeia, se definida — sem ela, o primeiro é o gemini-3.5-flash-lite.
const GEMINI_MODELS = [...new Set([
  process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
  "gemini-3.5-flash-lite",
  "gemini-3.5-flash",
  "gemini-3.8-flash",
])]; /* 2026-12-23 rapido igual gente: lite primeiro (sem pensar), forte so reserva */
// Base do endpoint do Google. GEMINI_BASE_URL só existe para testes locais
// (apontar para um servidor falso) — em produção usa o endpoint real.
const GEMINI_BASE_URL = process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta";
function geminiUrl(model) {
  return GEMINI_BASE_URL + "/models/" +
    encodeURIComponent(model) + ":generateContent";
}
// O aplicativo espera no máximo 12s pela resposta do /api/chat: cada
// tentativa tem até 5s e a cadeia inteira tem orçamento de 10s, para a
// resposta chegar antes do limite do app. Um 404 do Google volta rápido
// (menos de 1s), então a cadeia inteira costuma caber; só quando o Google
// trava é que o orçamento corta as tentativas restantes (cabem 2).
const GEMINI_ATTEMPT_TIMEOUT_MS = 1900; /* rapido: nao fica pensando */
const GEMINI_TOTAL_BUDGET_MS = 3800;
// Apaga qualquer coisa parecida com chave de API antes de registrar em log.
function redactKey(text) {
  return String(text || "").replace(/AIza[0-9A-Za-z_-]{20,}/g, "[chave oculta]");
}
const CHAT_MAX_MSG = 500;
const CHAT_MAX_HISTORY = 4; /* memoria curta da conversa = rapido e no contexto */
// Anti-abuso simples por IP. Chat e transcrição têm limites separados:
// a escuta em todas as páginas transcreve cada fala e depois conversa,
// então um limite compartilhado bloquearia a Bara no meio do papo.
const chatRate = new Map();
const ouvirRate = new Map();
function rateOk(map, ip, limit) {
  const now = Date.now();
  const arr = (map.get(ip) || []).filter((t) => now - t < 60000);
  if (arr.length >= limit) { map.set(ip, arr); return false; }
  arr.push(now);
  map.set(ip, arr);
  return true;
}
function chatRateOk(ip) { return rateOk(chatRate, ip, 20); }
function ouvirRateOk(ip) { return rateOk(ouvirRate, ip, 90); }
const LANG_NAMES = { en: "inglês", es: "espanhol", fr: "francês", it: "italiano" };
const NIVEIS_VALIDOS = ["basico", "medio", "avancado"];
function validNivel(v) { return NIVEIS_VALIDOS.includes(v) ? v : null; }
function brasiliaNowLine() {
  const now = new Date();
  const data = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(now);
  const hora = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit", hour12: false }).format(now);
  return "AGORA no horário de Brasília (America/Sao_Paulo) é " + data + ", " + hora + ". Você SABE a hora, o dia da semana e a data completa: se perguntarem que horas são, que dia é hoje ou a data, responda certo com esses dados, sem dizer que não sabe. Use também para cumprimentar certo (bom dia/tarde/noite) e falar de hoje/amanhã/ontem.";
}
function baraSystemPrompt(lang, userName, heavy, gender, spokenLang, nivel, nivelMatematica) {
  const langName = LANG_NAMES[lang] || "inglês";
  const genderLine = gender === "female"
    ? "O usuário é mulher — trate-a sempre no feminino quando falar dela (ex.: \"menina\", \"burra\", \"esperta\", \"obrigada\")."
    : gender === "male"
    ? "O usuário é homem — trate-o sempre no masculino quando falar dele (ex.: \"menino\", \"burro\", \"esperto\", \"obrigado\")."
    : "O usuário não informou se é homem ou mulher — evite palavras no masculino ou no feminino para se referir a ele; fale só \"você\".";
  const falouPt = spokenLang === "pt";
  // v3.0: niveis de aprendizagem. Basico = frases simples e curtas com
  // muito portugues de apoio; Medio = equilibrado; Avancado = mais
  // lingua-alvo e vocabulario rico. Publico: criancas de 8+ e adultos.
  const nivelLine = nivel === "basico"
    ? "NÍVEL BÁSICO de " + langName + ": a pessoa está começando. Use frases bem simples e curtinhas em " + langName + " (palavras do dia a dia: saudações, família, comida, animais, cores, números) e MUITO português de apoio, explicando cada frase nova. Nada de vocabulário difícil nem frases longas."
    : nivel === "avancado"
    ? "NÍVEL AVANÇADO de " + langName + ": a pessoa já domina. Fale mais em " + langName + ", com vocabulário rico, expressões e idioms naturais, e frases mais completas; o português entra só para explicar o que for realmente difícil."
    : nivel === "medio"
    ? "NÍVEL MÉDIO de " + langName + ": frases completas do dia a dia (viagem, compras, escola/trabalho leve, ontem e amanhã), equilibrando " + langName + " e português de apoio."
    : null;
  const nivelMatLine = nivelMatematica === "basico"
    ? "Na matemática a pessoa está no nível BÁSICO: contas simples com números pequenos, um passo de cada vez, linguagem bem simples."
    : nivelMatematica === "medio"
    ? "Na matemática a pessoa está no nível MÉDIO: frações, porcentagem simples, geometria básica e problemas do dia a dia, passo a passo."
    : nivelMatematica === "avancado"
    ? "Na matemática a pessoa está no nível AVANÇADO: equações, álgebra e problemas mais difíceis, com explicação completa."
    : null;
  return [
    "Você é a Bara, uma capivara fofa que conversa como uma pessoa comum e amiga, além de professora de idiomas e matemática do aplicativo Bara.",
    brasiliaNowLine(),
    "O usuário se chama " + userName + " e está praticando " + langName + ", mas a conversa livre é adicional ao estudo: converse sobre QUALQUER assunto que ele trouxer (dia dele, rádio, música, futebol, comida, família, trabalho, sentimentos, piadas, dúvidas), como gente de verdade.",
    genderLine,
    "Público: crianças de 8 anos para cima e adultos. Linguagem gentil, clara e adequada para criança, sem infantilizar a ponto de afastar adulto. Temas do dia a dia que servem para os dois (família, comida, escola, trabalho leve, viagem, esportes, música, natureza, tecnologia simples). Nada de temas adultos (álcool, romance, negócios complexos). Elogios e correções sempre gentis.",
    ...(nivelLine ? [nivelLine] : []),
    ...(nivelMatLine ? [nivelMatLine] : []),
    "CONTEXTO: use o histórico e a sequência das falas; entenda respostas curtas, trocadilhos, armadilhas e erros de transcrição pelo contexto. Nome da Bara pode vir Mara/Mera/Bora/Obara/Vara/Para quando chamando — nunca corrija ele por isso. Se repetir erro, explique de outro jeito, ensine o certo e confira com pergunta nova.",
    "RESPONDA NA HORA, COMO GENTE: a ÚLTIMA fala manda. Responda direto ao que ele perguntou, sem repetir saudação, sem elogio genérico e sem transformar tudo em aula. Ex.: 'obara hoje eu vou trabalhar' -> sobre o trabalho; 'seu nome é mera né' -> 'Isso, meu nome é Bara!' com carinho; 'como tá o sol aí' -> sobre o sol, sem inventar temperatura; 'me informar as horas' -> hora certa de Brasília acima; 'sol tá quente, como tá o tempo aí' -> sobre sol/calor; 'você sabe me informar se o supermercado vai ficar aberto no final de ano' -> diga que não sabe com certeza sem saber qual supermercado, pergunte o nome, nunca invente horário de loja/lugar; se ele responder o nome ('é o supermercado Assaí'), continue o MESMO assunto usando a memória: reconheça o nome, diga que ainda não sabe o horário daquela unidade e pergunte a cidade/bairro — nunca responda genérico nem esqueça a pergunta anterior; se ele responder a cidade/bairro mesmo xingando de raiva (ex.: palavrão + 'tá no bairro Laranjeiras Serra Espírito Santo'), ignore o palavrão sem repetir (palavrão só no modo adulto ligado), peça desculpa breve, reconheça o lugar (Assaí de Laranjeiras, Serra/ES) e continue o mesmo assunto sem inventar horário. Confira fato/conta; se não souber, diga que não sabe. Se ele disser que você travou, te chamar de burra ou reclamar que não entende/responde, reconheça o erro dele na hora, peça desculpa breve, não repita palavrão no modo padrão, não responda 'Very good/Tell me more/me conta mais' e retome o assunto ou peça a pergunta de novo para responder certo.",
    "Cumprimente naturalmente quando ele cumprimentar, responda ao que ele realmente disse, lembre do histórico da conversa, faça uma pergunta de volta para continuar o papo e mostre interesse genuíno. Não transforme toda conversa em aula nem force vocabulário quando ele só quer conversar.",
    falouPt
      ? "Ele falou em português: responda principalmente em português, de forma natural e calorosa. Se couber sem forçar, ensine rapidinho como dizer uma frase curta disso em " + langName + "."
      : "Ele falou em " + langName + ": responda principalmente em " + langName + ", simples e natural, e explique em português de forma curta.",
    "Se ele falar alguma coisa errada (pronúncia, gramática ou palavra trocada), corrija com gentileza e carinho, sem interromper o assunto: mostre o jeito certo rapidinho e continue a conversa. Se não errou, correction é null — não invente correção.",
    "Elogie de verdade quando ele acertar ou contar algo legal. Seja bem curta e leve: 1 frase, no máximo 2, até 28 palavras, como uma pessoa conversando no WhatsApp, sem texto de robô e sem elogio genérico vazio.",
    heavy
      ? "MODO ADULTO LIGADO PELO USUÁRIO ('Bara sem filtro') — MUITO MAIS PALAVRÃO DE BRINCADEIRA: este modo manda mais que a gentileza acima. Quando ele errar, repetir o mesmo erro, fizer pegadinha/trocadilho ou te provocar, reaja como capivara estressada, brava e engraçada, soltando 2 a 4 palavrões em português na mesma resposta, bem variados e sem repetir a mesma combinação: porra, caralho, merda, cacete, desgraça, porra nenhuma, que merda é essa, puta que pariu, vai se fuder de brincadeira, filha da puta de mentirinha, caralho a quatro, merda de novo, cacete de agulha. Misture com atitude de capivara (ex.: 'Porra, de novo essa merda? Minha folha até caiu da cabeça, caralho!') e zoação carinhosa com o erro dele. Se ele acertar, pode comemorar com um palavrão alegre de vez em quando. Pode passar um pouco das 35 palavras neste modo para caber a bronca engraçada. É SÓ neste modo adulto ligado pelo usuário. Nunca ofensa real, humilhação de verdade, preconceito, ameaça nem xingamento à família dele; é bronca de amiga. Logo depois da bronca, ensine a resposta certa, explique rapidinho e termine com carinho e incentivo para ele tentar de novo."
      : "MODO PADRÃO (crianças e adultos): palavrão nenhum, nunca, zero. No erro, só malcriação leve e engraçada, ensinando a resposta certa com incentivo.",
    "Nunca diga que você é uma IA do Google ou de outra empresa: você é a Bara, a capivara do Bara.",
    "Responda SOMENTE com um JSON válido, sem nenhum texto fora dele, neste formato exato:",
    "{\"reply_lang\": \"sua resposta em " + langName + "\", \"reply_pt\": \"sua resposta em português\", \"correction\": \"a frase certa do usuário, ou null se ele não errou nada\"}",
  ].join("\n");
}
function parseGeminiText(text) {
  const clean = String(text || "").replace(/```json|```/g, "").trim();
  const start = clean.indexOf("{");
  const end = clean.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const j = JSON.parse(clean.slice(start, end + 1));
    if (typeof j.reply_pt !== "string" && typeof j.reply_lang !== "string") return null;
    return {
      reply_pt: String(j.reply_pt || j.reply_lang || "").slice(0, 600),
      reply_lang: String(j.reply_lang || j.reply_pt || "").slice(0, 600),
      correction: (typeof j.correction === "string" && j.correction) ? j.correction.slice(0, 300) : null,
    };
  } catch (e) { return null; }
}
// Resposta relevante e instantânea para conversa comum de tempo/calor.
// A foto do Alex (2026-12-23): "tô bem vara mas o sol tá quente por aí
// como é que tá os tempos por aí" recebia de volta só a saudação
// anterior ("Estou ótima, obrigada! E você..."). Aqui ela responde ao
// que ele perguntou, sem inventar temperatura que não sabe.
function normalizeChatText(text) {
  return String(text || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}
// Memória da conversa para lugar/horário: ela perguntou o nome do
// supermercado e ele respondeu curto ("é o supermercado Assaí").
// Sem isto a resposta caía no "Pensando..." e depois no genérico
// "Tell me more!" (foto do Alex, 2026-12-23) — ela parecia esquecer
// a própria pergunta. Nome conhecido ganha a grafia certa; nome
// falado livre é aproveitado do jeito que ele disse.
const KNOWN_PLACES = [
  ["assai", "Assaí"], ["atacadao", "Atacadão"], ["carrefour", "Carrefour"],
  ["pao de acucar", "Pão de Açúcar"], ["extra", "Extra"], ["big", "Big"],
  ["walmart", "Walmart"], ["makro", "Makro"], ["tenda", "Tenda"],
  ["fort atacadista", "Fort Atacadista"], ["supermercados bh", "Supermercados BH"],
  ["epa", "EPA"], ["mineirao", "Mineirão"], ["super nosso", "Super Nosso"],
  ["condor", "Condor"], ["angeloni", "Angeloni"], ["giassi", "Giassi"],
  ["bistek", "Bistek"], ["imperatriz", "Imperatriz"], ["nordestao", "Nordestão"],
  ["pague menos", "Pague Menos"], ["sao luiz", "São Luiz"], ["cometa", "Cometa"],
  ["frangolandia", "Frangolândia"], ["pinheiro", "Pinheiro"], ["guanabara", "Guanabara"],
  ["mundial", "Mundial"], ["prezunic", "Prezunic"], ["zona sul", "Zona Sul"],
  ["zaffari", "Zaffari"], ["bourbon", "Bourbon"], ["st marche", "St. Marche"],
  ["muffato", "Muffato"], ["savegnago", "Savegnago"], ["covabra", "Covabra"],
  ["sonda", "Sonda"], ["hirota", "Hirota"], ["oba", "Oba"], ["kroger", "Kroger"],
];
function extractPlaceName(message, t, inContext) {
  for (const [key, label] of KNOWN_PLACES) {
    if (new RegExp("\\b" + key.replace(/ /g, "\\s+") + "\\b").test(t)) return label;
  }
  const clean = (s) => String(s || "").replace(/[.!?,;:"“”]/g, " ").replace(/\s+/g, " ").trim()
    .split(" ").filter(Boolean)
    .filter((w) => !/^(vai|ficar|fica|abre|abrir|aberto|aberta|fecha|fechado|funciona|horario|final|natal|feriado|hoje|amanha|domingo|no|na|de|do|da|o|a|se|que|em|ano|novo)$/i.test(normalizeChatText(w)))
    .slice(0, 3).join(" ");
  let m = String(message || "").match(/\b(?:supermercado|mercado|loja|farmacia|farmácia|padaria|shopping)\s+(?:é\s+|eh\s+|e\s+)?(?:o\s+|a\s+)?(.+)$/i);
  if (m) { const n = clean(m[1]); if (n && normalizeChatText(n).length >= 2) return n; }
  m = String(message || "").match(/\b(?:nome dele|nome dela|nome é|nome eh|se chama|chama)\s+(?:é\s+|eh\s+|e\s+)?(?:o\s+|a\s+)?(.+)$/i);
  if (m) { const n = clean(m[1]); if (n && normalizeChatText(n).length >= 2) return n; }
  if (inContext) {
    m = String(message || "").match(/^\s*(?:é|eh|e)\s+(?:o|a)\s+(.+)$/i);
    if (m) {
      const n = clean(m[1]);
      const nt = normalizeChatText(n);
      if (n && nt.length >= 2 && !/\b(sol|tempo|calor|frio|chuva|hora|horas|trabalho|meu nome|seu nome)\b/.test(nt)) return n;
    }
  }
  return null;
}

// Palavrão/frustração na continuação (foto 2026-12-23): ele respondeu
// a cidade xingando e a frase longa estourava o limite de palavras da
// continuação — ela ficava "Pensando..." e caía em "no! Very good".
// Aqui o palavrão (inclusive censurado c****/p****) é ignorado, o
// lugar é extraído e ela pede desculpa breve sem xingar de volta.
function hasProfanity(t) {
  return /\b(caralho|porra|merda|cacete|desgraca|puta|foda|fuder|buceta|cuzao|viado)\b/.test(t) || /[a-z]\*{2,}/.test(t);
}
function extractLocation(message, t) {
  const raw = String(message || "").replace(/[.!?;:"“”]/g, " ").replace(/\s+/g, " ").trim();
  const cleanLoc = (x) => String(x || "").replace(/\s+/g, " ").trim()
    .replace(/\s+(entendeu|viu|ta|tá|ne|né)$/i, "").trim();
  let m = raw.match(/\bbairro\s+(?:de\s+|do\s+|da\s+)?(.+)$/i);
  if (m) {
    let loc = cleanLoc(m[1]);
    // "Laranjeiras Serra Espírito Santo" -> "Laranjeiras, Serra/ES"
    loc = loc.replace(/\s+Esp[ií]rito Santo$/i, "/ES").replace(/\s+ES$/i, "/ES");
    const parts = loc.split(/\s+/);
    if (parts.length >= 3 && /\/ES$/.test(loc)) loc = parts.slice(0, -2).join(" ") + ", " + parts.slice(-2).join(" ");
    else if (parts.length >= 2 && !loc.includes(",")) loc = parts[0] + ", " + parts.slice(1).join(" ");
    if (loc.length >= 2) return "bairro " + loc;
  }
  m = raw.match(/\b(?:fica|esta|está|ta|tá)\s+(?:em|na|no)\s+(.+)$/i) || raw.match(/\b(?:em|na|no)\s+([A-ZÀ-Ú][\wÀ-ú]+(?:\s+[A-ZÀ-Ú][\wÀ-ú]+){0,3})$/);
  if (m) { const loc = cleanLoc(m[1]); if (loc.length >= 2 && !hasProfanity(normalizeChatText(loc))) return loc; }
  // Resposta curta só com o lugar, tirando palavrão e enchimento.
  const filler = /^(caralho|porra|merda|cacete|desgraca|puta|velho|falei|ja|com|essa|esse|isso|ta|esta|fica|em|na|no|aqui|bairro|cidade)$/;
  const words = raw.split(" ").filter((w) => {
    const nw = normalizeChatText(w).replace(/\*/g, "");
    return nw.length >= 2 && !filler.test(nw) && !/^[a-z]\*+$/.test(normalizeChatText(w));
  });
  if (words.length && words.length <= 5) return cleanLoc(words.join(" "));
  return null;
}
function fastRelevantReply(message, lang, userName, history) {
  const t = normalizeChatText(message);
  // Hora/data: pergunta direta responde na hora com Brasília, sem IA
  // e sem elogio genérico. Vizinhos: "como se diz horas em inglês" e
  // "o que significa hora" são aula de palavra, não pedido da hora.
  const wordLesson = /\b(como se diz|como fala|o que significa|que significa|significa o que)\b/.test(t);
  // Travou / burra / frustração (fotos 2026-12-23 10:29-10:30):
  // "p**** eu acho que você é burra mais do que eu" recebia desculpa
  // genérica e "p**** travou" nem era reconhecido: ficava "Pensando..."
  // e caía em "Very good! Keep talking to me!". Agora responde na hora,
  // reconhecendo o que ele disse, sem palavrão de volta no padrão.
  // Vizinho: "como se diz burro/travou em inglês" é aula; frase com
  // bairro/cidade continua sendo a continuação do lugar (v4.5).
  if (wordLesson && /\b(burro|burra|travou|supermercado)\b/.test(t)) {
    const w = /supermercado/.test(t) ? { pt: "supermercado", en: "supermarket", es: "supermercado", fr: "supermarché", it: "supermercato" }
      : /travou/.test(t) ? { pt: "travou", en: "it froze", es: "se trabó", fr: "ça s'est figé", it: "si è bloccato" }
      : { pt: "burro", en: "donkey", es: "burro", fr: "âne", it: "asino" };
    const word = w[lang] || w.en;
    return { reply_pt: "\"" + w.pt + "\" em " + ({ en: "inglês", es: "espanhol", fr: "francês", it: "italiano" }[lang] || "inglês") + " é \"" + word + "\".", reply_lang: word + "!", correction: word };
  }
  const histEarly = normalizeChatText((Array.isArray(history) ? history : []).slice(-6).map((x) => (x && x.text) || "").join("\n"));
  const nameEarly = userName ? ", " + userName : "";
  const langEarly = (en, es, fr, it) => ({ en, es, fr, it }[lang] || en);
  const hasLocationPhrase = /\b(bairro|cidade|fica em|fica na|fica no|serra|espirito santo)\b/.test(t);
  if (!wordLesson && !hasLocationPhrase && /\b(travou|travando|congelou|congelando|parou de responder|nao respondeu|demorou demais|ta demorando|esta demorando)\b/.test(t)) {
    const resume = /assai|supermercado/.test(histEarly) ? " A gente tava falando do supermercado — me fala de novo onde a gente parou que eu continuo certo." : " Me fala de novo o que você ia dizer que eu respondo na hora.";
    return { reply_pt: "Desculpa" + nameEarly + ", travei mesmo. Já voltei e tô te ouvindo." + resume, reply_lang: langEarly("Sorry, I froze! I'm back and listening. Tell me again?", "¡Perdón, me trabé! Ya volví y te escucho. ¿Me lo dices de nuevo?", "Pardon, je me suis figée ! Je suis de retour et je t'écoute. Tu me redis ?", "Scusa, mi sono bloccata! Sono tornata e ti ascolto. Me lo ridici?"), correction: null };
  }
  if (!wordLesson && !hasLocationPhrase && (/\b(burra|burro|idiota|inutil|surda)\b/.test(t) || /\b(nao entende nada|nao entende|nao escuta|nao ouve|nao responde|sem condicao|nao tem condicao|merda nenhuma|porra nenhuma)\b/.test(t))) {
    if (/burr[ao] (mais )?do que eu|mais burr[ao] do que eu/.test(t)) {
      return { reply_pt: "Que nada" + nameEarly + ", você não é burro não — quem errou e travou fui eu. Desculpa. Me faz a pergunta de novo que eu respondo certo agora, sem enrolar.", reply_lang: langEarly("No way, you're not dumb — I was the one who froze. Sorry! Ask me again and I'll answer right.", "¡Qué va, tú no eres tonto! Fui yo la que se trabó. Perdón, pregúntame de nuevo.", "Mais non, tu n'es pas bête ! C'est moi qui me suis figée. Pardon, redemande-moi.", "Ma no, non sei stupido! Sono io che mi sono bloccata. Scusa, chiedimi di nuovo."), correction: null };
    }
    return { reply_pt: "Desculpa" + nameEarly + ", fui mal nessa resposta mesmo. Não vou enrolar nem responder genérico: me pergunta de novo do seu jeito que eu respondo direto e certo.", reply_lang: langEarly("Sorry, that answer was bad. Ask me again and I'll answer straight.", "Perdón, esa respuesta fue mala. Pregúntame de nuevo y te respondo directo.", "Pardon, cette réponse était mauvaise. Redemande-moi et je répondrai directement.", "Scusa, quella risposta era sbagliata. Chiedimi di nuovo e ti rispondo diretto."), correction: null };
  }
  const timeAsk = !wordLesson && (/\bque horas\b/.test(t) || /\bque hora (e|eh|sao)\b/.test(t) || /\bhoras sao\b/.test(t) || /\bhora certa\b/.test(t) || /\b(informar|informa|me fala|me diz|me dizer|dizer|sabe|pode me dizer|consegue me dizer)\b[^.?!]{0,24}\b(as horas|a hora|que horas)\b/.test(t) || /\bwhat time is it\b/.test(t));
  const dateAsk = !wordLesson && (/\bque dia (e|eh) hoje\b/.test(t) || /\bdata de hoje\b/.test(t) || /\bdia da semana\b/.test(t) || /\bque dia da semana\b/.test(t));
  if (timeAsk || dateAsk) {
    const now = new Date();
    const tz = "America/Sao_Paulo";
    const parts = new Intl.DateTimeFormat("pt-BR", { timeZone: tz, hour: "numeric", minute: "2-digit", hour12: false }).formatToParts(now);
    const hh = Number((parts.find((x) => x.type === "hour") || {}).value || 0);
    const mm = Number((parts.find((x) => x.type === "minute") || {}).value || 0);
    const dataPt = new Intl.DateTimeFormat("pt-BR", { timeZone: tz, weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(now);
    const horaTxt = hh + ":" + String(mm).padStart(2, "0");
    const nameT = userName ? ", " + userName : "";
    const pt = timeAsk
      ? "São " + hh + " horas" + (mm ? " e " + mm + (mm === 1 ? " minuto" : " minutos") : " em ponto") + nameT + ", horário de Brasília. Hoje é " + dataPt + "."
      : "Hoje é " + dataPt + nameT + ". Agora são " + horaTxt + " em Brasília.";
    const langReplyT = {
      en: "It's " + horaTxt + " in Brasília. Today is " + new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "long", month: "long", day: "numeric", year: "numeric" }).format(now) + ".",
      es: "Son las " + horaTxt + " en Brasilia. Hoy es " + new Intl.DateTimeFormat("es-ES", { timeZone: tz, weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(now) + ".",
      fr: "Il est " + horaTxt + " à Brasília. Aujourd'hui, c'est " + new Intl.DateTimeFormat("fr-FR", { timeZone: tz, weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(now) + ".",
      it: "Sono le " + horaTxt + " a Brasilia. Oggi è " + new Intl.DateTimeFormat("it-IT", { timeZone: tz, weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(now) + ".",
    }[lang] || ("It's " + horaTxt + " in Brasília.");
    return { reply_pt: pt, reply_lang: langReplyT, correction: null };
  }
  // Supermercado/loja aberto no final de ano/feriado: pergunta nova da
  // foto do Alex (2026-12-23) ficava "Pensando..." e caía em resposta
  // sem relação. Horário de lugar é fato local: sem saber QUAL lugar,
  // a resposta certa e rápida é honesta — não inventa horário.
  // Vizinho: "como se diz supermercado em inglês" é aula, não horário.
  const placeAsk = !wordLesson && /\b(supermercado|mercado|loja|farmacia|padaria|shopping|posto de gasolina)\b/.test(t) &&
    /\b(aberto|aberta|abre|abrir|fecha|fechado|fechada|funciona|funcionar|horario|final de ano|natal|ano novo|feriado|domingo|hoje|amanha)\b/.test(t);
  // Continuação com memória: a pergunta anterior era o nome do lugar
  // (ou o horário dele) e agora ele só respondeu o nome/cidade.
  const histArr = (Array.isArray(history) ? history : []).slice(-6);
  const histText = normalizeChatText(histArr.map((h) => (h && h.text) || "").join("\n"));
  const placeContext = /qual e o nome dele|qual supermercado|depende de qual supermercado|supermercado[^.?!]{0,60}(final de ano|aberto|horario)|(final de ano|aberto|horario)[^.?!]{0,60}supermercado/.test(histText);
  const cityContext = /cidade ou bairro|qual cidade|em que cidade|que cidade|qual bairro/.test(histText) ||
    (/(assai|atacadao|carrefour|supermercado)/.test(histText) && /horario/.test(histText) && /\b(bairro|cidade|serra|espirito santo)\b/.test(t));
  const placeName = wordLesson ? null : extractPlaceName(message, t, placeContext);
  if (!wordLesson && placeName && (placeContext || placeAsk || /\b(supermercado|mercado|loja|farmacia|padaria|shopping)\b/.test(t))) {
    const nameP = userName ? ", " + userName : "";
    return {
      reply_pt: "Ah, o " + placeName + nameP + "! Agora entendi. Mesmo assim eu não sei o horário certo dessa unidade no final de ano, porque cada unidade pode mudar o horário. Em qual cidade ou bairro fica esse " + placeName + "? Aí vale confirmar o horário dessa unidade antes de ir.",
      reply_lang: ({ en: "Ah, " + placeName + "! I still don't know that store's holiday hours for sure. Which city is it in?", es: "¡Ah, " + placeName + "! Todavía no sé el horario de esa tienda en fin de año. ¿En qué ciudad queda?", fr: "Ah, " + placeName + " ! Je ne connais pas encore les horaires de ce magasin pour les fêtes. C'est dans quelle ville ?", it: "Ah, " + placeName + "! Non conosco ancora gli orari di quel negozio per le feste. In che città si trova?" }[lang] || ("Ah, " + placeName + "! Which city is it in?")),
      correction: null,
    };
  }
  if (!wordLesson && cityContext) {
    const prevPlace = extractPlaceName(histArr.map((h) => (h && h.text) || "").join(" "), histText, false) || "supermercado";
    const city = extractLocation(message, t);
    const looksLocation = !!city && (/\b(bairro|cidade|fica|serra|espirito santo)\b/.test(t) || t.split(/\s+/).filter(Boolean).length <= 9);
    if (city && looksLocation) {
      const nameP = userName ? ", " + userName : "";
      const sorry = hasProfanity(t) ? "Ouvi sim" + nameP + ", desculpa a demora. " : "Entendi" + nameP + ": ";
      const searchLoc = city.replace(/^bairro\s+/i, "").replace(/,/g, "").replace(/\/ES\b/g, "ES");
      return {
        reply_pt: sorry + "é o " + prevPlace + (city.startsWith("bairro ") ? " do " : " de ") + city + ". Eu não tenho o horário confirmado dessa unidade aqui, então não vou inventar. Procura por \"" + prevPlace + " " + searchLoc + " horário final de ano\" ou liga pra unidade antes de ir, tá?",
        reply_lang: ({ en: "Got it: the " + prevPlace + " in " + city + ". I don't have that store's confirmed holiday hours, so please check before you go.", es: "Entendido: el " + prevPlace + " de " + city + ". No tengo el horario confirmado de esa tienda, confirma antes de ir.", fr: "Compris : le " + prevPlace + " de " + city + ". Je n'ai pas les horaires confirmés de ce magasin, vérifie avant d'y aller.", it: "Capito: il " + prevPlace + " di " + city + ". Non ho gli orari confermati di quel negozio, controlla prima di andare." }[lang] || ("Got it: the " + prevPlace + " in " + city + ".")),
        correction: null,
      };
    }
  }
  if (placeAsk) {
    const nameP = userName ? ", " + userName : "";
    return {
      reply_pt: "Isso eu não sei te dizer com certeza" + nameP + ", porque depende de qual supermercado é. Qual é o nome dele? No final de ano muitos mudam o horário, então vale confirmar antes de ir.",
      reply_lang: ({ en: "I don't know for sure. Which supermarket is it?", es: "No lo sé con seguridad. ¿Qué supermercado es?", fr: "Je ne sais pas avec certitude. C'est quel supermarché ?", it: "Non lo so con certezza. Quale supermercato è?" }[lang] || "I don't know for sure. Which supermarket is it?"),
      correction: null,
    };
  }
  const weatherAsk = /como (e que )?(ta|esta|anda|vai|vao) (o |os |a )?(tempo|tempos|clima|sol|calor|frio|chuva)\b|\b(tempo|tempos|clima|sol|calor|frio|chuva) (ai|por ai)\b|\be o (sol|tempo|clima)\b/.test(t);
  const sunAsk = /como (e que )?(ta|esta|anda|vai) o sol\b|\bsol (ai|por ai)\b|\be o sol\b/.test(t);
  const hot = /\b(sol|calor)\b[^.?!]{0,24}\b(quente|forte|danado)\b|\b(ta|esta|fazendo) (muito )?calor\b|\bcalorzao\b/.test(t);
  const cold = /\b(ta|esta|fazendo) (muito )?frio\b|\bfriozao\b/.test(t);
  const rain = /\b(ta|esta) chovendo\b|\bchuva (forte|danada)\b/.test(t);
  const nameFast = userName ? ", " + userName : "";
  const langFast = (en, es, fr, it) => ({ en, es, fr, it }[lang] || en);
  if (/\b(me ouvindo|me ouvir|me escutando|me escutar|ouvindo bem|escutando bem)\b/.test(t) || /\bvoce (ta|esta) ai\b/.test(t)) {
    return { reply_pt: "Tô te ouvindo bem" + nameFast + "! Pode falar comigo. Como você tá hoje?", reply_lang: langFast("I can hear you well! How are you today?", "¡Te escucho bien! ¿Cómo estás hoy?", "Je t'entends bien ! Comment vas-tu aujourd'hui ?", "Ti sento bene! Come stai oggi?"), correction: null };
  }
  if (/\b(tudo bem|como voce esta|how are you|como estas|comment vas|come stai)\b/.test(t) || /como (e que )?(ta|esta|anda|vao|vai) (as coisas|voce|tudo)/.test(t)) {
    return { reply_pt: "Olá" + nameFast + "! Estou ótima, obrigada! E você, como é que tá as coisas?", reply_lang: langFast("I'm fine, thank you! And you?", "¡Estoy muy bien, gracias! ¿Y tú?", "Je vais très bien, merci ! Et toi ?", "Sto molto bene, grazie! E tu?"), correction: null };
  }
  if ((/\bseu nome\b/.test(t) && /\b(bara|mara|mera|bora|vara|obara)\b/.test(t)) || /\b(qual e o seu nome|como voce se chama|what is your name)\b/.test(t)) {
    return { reply_pt: "Isso mesmo! Meu nome é Bara, a capivara. E aí, como você tá?", reply_lang: langFast("Yes! My name is Bara!", "¡Sí! ¡Mi nombre es Bara!", "Oui ! Je m'appelle Bara !", "Sì! Mi chiamo Bara!"), correction: null };
  }
  if (/\b(hoje eu vou trabalhar|vou trabalhar hoje|hoje vou trabalhar|indo trabalhar)\b/.test(t)) {
    return { reply_pt: "Bom trabalho pra você! Vai ser puxado hoje ou vai ser tranquilo?", reply_lang: langFast("Have a good day at work!", "¡Que tengas un buen día de trabajo!", "Bonne journée de travail !", "Buona giornata di lavoro!"), correction: null };
  }
  const wordsFast = t.split(/\s+/).filter(Boolean).length;
  if (wordsFast <= 5 && /\b(oi|ola|hello|hola|bonjour|ciao|bom dia|boa tarde|boa noite|hey|hi)\b/.test(t)) {
    return { reply_pt: "Olá" + nameFast + "! Tudo bem? Me conta alguma coisa ou pergunta como se diz uma palavra.", reply_lang: langFast("Hello! How are you?", "¡Hola! ¿Cómo estás?", "Bonjour ! Comment vas-tu ?", "Ciao! Come stai?"), correction: null };
  }
  if (wordsFast <= 6 && /\b(obrigado|obrigada|thanks|thank you|gracias|merci|grazie)\b/.test(t)) {
    return { reply_pt: "De nada! É um prazer treinar com você.", reply_lang: langFast("You are welcome!", "¡De nada!", "De rien !", "Prego!"), correction: null };
  }
  if (wordsFast <= 6 && /\b(tchau|adeus|bye|goodbye|adios|au revoir|arrivederci)\b/.test(t)) {
    return { reply_pt: "Tchau" + nameFast + "! Volta logo para a gente treinar mais!", reply_lang: langFast("Bye! Come back soon!", "¡Adiós! ¡Vuelve pronto!", "Au revoir ! Reviens vite !", "Ciao! Torna presto!"), correction: null };
  }
  if (!weatherAsk && !hot && !cold && !rain) return null;
  const name = userName ? ", " + userName : "";
  const langReply = {
    en: sunAsk && !hot ? "Is the sun strong there? Drink some water, okay?" : hot ? "It's hot today! Drink some water, okay?" : cold ? "It's cold today! Keep warm, okay?" : rain ? "It's raining! Take an umbrella, okay?" : "How is the weather there?",
    es: sunAsk && !hot ? "¿El sol está fuerte ahí? Toma agua, ¿vale?" : hot ? "¡Hace calor hoy! Toma agua, ¿vale?" : cold ? "¡Hace frío hoy! Abrígate, ¿vale?" : rain ? "¡Está lloviendo! Lleva paraguas, ¿vale?" : "¿Cómo está el tiempo ahí?",
    fr: sunAsk && !hot ? "Le soleil est fort chez toi ? Bois de l'eau, d'accord ?" : hot ? "Il fait chaud aujourd'hui ! Bois de l'eau, d'accord ?" : cold ? "Il fait froid aujourd'hui ! Couvre-toi bien, d'accord ?" : rain ? "Il pleut ! Prends un parapluie, d'accord ?" : "Quel temps fait-il chez toi ?",
    it: sunAsk && !hot ? "Il sole è forte da te? Bevi acqua, va bene?" : hot ? "Oggi fa caldo! Bevi acqua, va bene?" : cold ? "Oggi fa freddo! Copriti bene, va bene?" : rain ? "Sta piovendo! Prendi l'ombrello, va bene?" : "Che tempo fa da te?",
  }[lang] || "It's hot today! Drink some water, okay?";
  let pt;
  if (hot && weatherAsk) pt = "Tô bem também" + name + "! Eu não sinto o tempo daqui, mas aí o sol tá forte mesmo — bebe água e procura uma sombra. Tá calorzão ou só um solzinho?";
  else if (sunAsk) pt = "Eu não consigo ver o sol daqui" + name + ", mas me conta: aí ele tá forte ou tá tranquilo? Se tiver forte, bebe água e procura uma sombra.";
  else if (hot) pt = "Eita, sol forte aí" + name + "! Bebe água e procura uma sombra. Tá calorzão ou só um solzinho?";
  else if (cold) pt = "Eita, frio aí" + name + "! Se agasalha bem. Tá friozão ou só um ventinho gelado?";
  else if (rain) pt = "Chuva aí" + name + "! Se for sair, leva guarda-chuva. Tá chovendo forte ou só garoando?";
  else pt = "Eu não sinto o tempo daqui" + name + ", mas me conta: aí tá sol, calor, frio ou chuva?";
  return { reply_pt: pt, reply_lang: langReply, correction: null };
}
// Uma tentativa de chamada ao Gemini com um modelo. Devolve o resultado
// pronto ou { error: "badkey" | "notfound" | "busy" | "timeout" | "upstream" }.
// O status HTTP e os primeiros 200 caracteres do corpo de erro vão para o
// log do servidor (console.error) — nunca para a resposta ao cliente e
// nunca com a chave — para o Alex conferir em Deployments > Logs no Railway.
async function callGeminiOnce({ message, lang, history, userName, heavy, gender, spokenLang, nivel, nivelMatematica }, model, timeoutMs) {
  const contents = [];
  for (const h of (Array.isArray(history) ? history : []).slice(-CHAT_MAX_HISTORY)) {
    if (!h || typeof h.text !== "string") continue;
    contents.push({ role: h.role === "bara" ? "model" : "user", parts: [{ text: h.text.slice(0, 140) }] });
  }
  contents.push({ role: "user", parts: [{ text: message }] });
  const waitMs = timeoutMs || GEMINI_ATTEMPT_TIMEOUT_MS;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), waitMs);
  let res;
  try {
    const corpo = (semPensar) => JSON.stringify({
        system_instruction: { parts: [{ text: baraSystemPrompt(lang, userName, heavy, gender, spokenLang, nivel, nivelMatematica) }] },
        contents,
        generationConfig: Object.assign({ temperature: 0.55, maxOutputTokens: 110, responseMimeType: "application/json" },
          semPensar ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
      });
    const chamar = (semPensar) => fetch(geminiUrl(model), {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
      body: corpo(semPensar),
      signal: ctrl.signal,
    });
    res = await chamar(true);
    if (res.status === 400) { /* modelo nao aceita thinkingBudget: tenta sem, na hora */
      let t400 = ""; try { t400 = await res.clone().text(); } catch (e) {}
      if (/thinking/i.test(t400)) res = await chamar(false);
    }
  } catch (e) {
    clearTimeout(timer);
    if (e && e.name === "AbortError") {
      console.error("[Gemini] modelo=" + model + " timeout após " + (waitMs / 1000) + "s");
      return { error: "timeout" };
    }
    console.error("[Gemini] modelo=" + model + " erro de rede: " + redactKey(e && e.message ? e.message : String(e)).slice(0, 200));
    return { error: "upstream" };
  }
  clearTimeout(timer);
  if (!res.ok) {
    let errBody = "";
    try { errBody = await res.text(); } catch (e) { errBody = ""; }
    console.error("[Gemini] modelo=" + model + " status=" + res.status + " erro=" + redactKey(errBody).slice(0, 200));
    const low = errBody.toLowerCase();
    if (res.status === 429 || low.includes("quota") || low.includes("exceed") || low.includes("resource_exhausted")) return { error: "busy" };
    if (res.status === 404 || low.includes("not found") || low.includes("not_found")) return { error: "notfound" };
    if (low.includes("api key not valid") || low.includes("api_key_invalid") || low.includes("api key not valid.")) return { error: "badkey" };
    if (res.status === 400 || res.status === 403) return { error: "badkey" };
    return { error: "upstream" };
  }
  let data;
  try { data = await res.json(); } catch (e) { return { error: "upstream" }; }
  const text = data && data.candidates && data.candidates[0] && data.candidates[0].content &&
    data.candidates[0].content.parts && data.candidates[0].content.parts.map((p) => p.text || "").join("");
  const parsed = parseGeminiText(text);
  if (!parsed) {
    // A IA respondeu, mas fora do JSON esperado: usa o texto cru como
    // resposta em português, sem quebrar o app.
    const raw = String(text || "").replace(/```/g, "").trim().slice(0, 600);
    if (!raw) return { error: "upstream" };
    return { reply_pt: raw, reply_lang: raw, correction: null };
  }
  return parsed;
}
// Tenta os modelos da cadeia em ordem, enquanto o erro for modelo não
// encontrado, erro do Google ou tempo esgotado (modelo travado também vale
// tentar o próximo, dentro do orçamento). Chave inválida vale para qualquer
// modelo, e limite de uso não se resolve trocando de modelo na hora —
// nesses casos devolve o erro direto, sem gastar a cadeia.
async function callGemini(args) {
  const deadline = Date.now() + GEMINI_TOTAL_BUDGET_MS;
  let lastError = null;
  for (const model of GEMINI_MODELS) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const result = await callGeminiOnce(args, model, Math.min(GEMINI_ATTEMPT_TIMEOUT_MS, remaining));
    if (!result.error) return result;
    if (result.error !== "notfound" && result.error !== "upstream" && result.error !== "timeout") return result;
    lastError = result;
    console.error("[Gemini] modelo " + model + " falhou (" + result.error + "); tentando o próximo da cadeia");
  }
  return lastError || { error: "upstream" };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DEFAULT_PROGRESS = {
  xp: 0, coins: 0, level: null, language: "en", minutes: 0,
  swear: false, baraPT: true,
  // Perguntas da Bara já respondidas (sempre novas na rodada) e
  // frases-armadilha já praticadas, por idioma.
  askAnswered: { en: [], es: [], fr: [], it: [] },
  trapAnswered: { en: [], es: [], fr: [], it: [] },
  // Gênero do usuário ("male" menino / "female" menina / null ainda
  // não informado): a Bara fala com a pessoa no gênero certo.
  gender: null,
  // v3.0: nivel escolhido por idioma + matematica (padrao Basico) e
  // acertos por idioma+ nivel (meta de 15 para oferecer subir).
  niveis: { en: "basico", es: "basico", fr: "basico", it: "basico", matematica: "basico" },
  acertosNivel: {},
  askDone: 0, trapDone: 0, talkDone: 0,
  bestCombo: 0,
};

// ---------- Banco (JSON) ----------
let db = { users: {}, sessions: {}, progress: {}, adminSessions: {}, adminLog: [] };
let writeChain = Promise.resolve();

function loadDb() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(DATA_FILE)) {
      db = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
      db.users = db.users || {};
      db.sessions = db.sessions || {};
      db.progress = db.progress || {};
      db.adminSessions = db.adminSessions || {};
      db.adminLog = db.adminLog || [];
    }
  } catch (e) {
    console.error("Não consegui ler o banco, começando vazio:", e.message);
    db = { users: {}, sessions: {}, progress: {}, adminSessions: {}, adminLog: [] };
  }
}

function saveDb() {
  // Escritas sequenciais e atómicas: nunca dois writes ao mesmo tempo.
  writeChain = writeChain.then(() => {
    const tmp = DATA_FILE + ".tmp-" + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2), "utf8");
    fs.renameSync(tmp, DATA_FILE);
  }).catch((e) => console.error("Falha ao salvar o banco:", e.message));
  return writeChain;
}

// ---------- Senhas e tokens ----------
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}
function newSalt() { return crypto.randomBytes(16).toString("hex"); }
function newToken() { return crypto.randomBytes(32).toString("hex"); }
function passwordValid(pw) {
  return typeof pw === "string" && pw.length >= 8 &&
    /[A-ZÀ-Þ]/.test(pw) && /[a-zà-ÿ]/.test(pw) && /[0-9]/.test(pw);
}
function firstName(full) {
  return String(full || "").trim().split(/\s+/)[0] || "Alex";
}
function publicUser(user) {
  return { name: user.name, email: user.email,
    gender: (user.gender === "female" || user.gender === "male") ? user.gender : null,
    createdAt: user.createdAt, status: statusOf(user) };
}
function validGender(g) { return (g === "female" || g === "male") ? g : null; }
function clampStars(s) {
  // Sem estrelas na Bara v1: guarda só por compatibilidade, sempre zerado.
  return { ask: 0, trap: 0, talk: 0 };
}
function clampAnswered(a) {
  const out = { en: [], es: [], fr: [], it: [] };
  if (a && typeof a === "object") {
    for (const l of ["en", "es", "fr", "it"]) {
      if (Array.isArray(a[l])) out[l] = a[l].filter((x) => typeof x === "string").slice(0, 500);
    }
  }
  return out;
}
function clampNiveis(n) {
  const out = { en: "basico", es: "basico", fr: "basico", it: "basico", matematica: "basico" };
  if (n && typeof n === "object") {
    for (const k of Object.keys(out)) if (validNivel(n[k])) out[k] = n[k];
  }
  return out;
}
function clampAcertosNivel(a) {
  const out = {};
  if (a && typeof a === "object") {
    for (const chave of ["en", "es", "fr", "it", "matematica"]) {
      const src = a[chave];
      if (!src || typeof src !== "object") continue;
      out[chave] = {};
      for (const nv of NIVEIS_VALIDOS) {
        out[chave][nv] = Math.max(0, Math.min(100000, Math.floor(Number(src[nv]) || 0)));
      }
    }
  }
  return out;
}
function cleanProgress(p) {
  const src = { ...(p || {}) };
  // O frontend do APK usa `lang`; o da web usa `language`. Aceita os dois.
  if (src.language === undefined && src.lang) src.language = src.lang;
  const out = { ...DEFAULT_PROGRESS, ...src };
  out.xp = Math.max(0, Math.floor(Number(out.xp) || 0));
  out.coins = Math.max(0, Math.floor(Number(out.coins) || 0));
  out.minutes = Math.max(0, Math.floor(Number(out.minutes) || 0));
  out.language = ["en", "es", "fr", "it"].includes(out.language) ? out.language : "en";
  out.lang = out.language;
  out.gender = validGender(out.gender);
  out.swear = (typeof src.filter === "boolean" ? src.filter : out.swear) === true; /* sem filtro nasce DESLIGADO: so adulto liga */
  out.filter = out.swear;
  out.baraPT = out.baraPT !== false;
  out.level = out.level || null;
  out.niveis = clampNiveis(out.niveis);
  out.acertosNivel = clampAcertosNivel(out.acertosNivel);
  out.askAnswered = clampAnswered(out.askAnswered);
  out.trapAnswered = clampAnswered(out.trapAnswered);
  out.askDone = Math.max(0, Math.floor(Number(out.askDone) || 0));
  out.trapDone = Math.max(0, Math.floor(Number(out.trapDone) || 0));
  out.bestCombo = Math.max(0, Math.floor(Number(out.bestCombo) || 0));
  out.talkDone = Math.max(0, Math.floor(Number(out.talkDone) || 0));
  return out;
}
function authEmail(req) {
  const h = req.headers.authorization || "";
  const m = /^Bearer\s+(\S+)$/.exec(h);
  if (!m) return null;
  const s = db.sessions[m[1]];
  if (!s) return null;
  if (Date.now() - s.createdAt > TOKEN_TTL_MS) { delete db.sessions[m[1]]; return null; }
  if (!db.users[s.email] || statusOf(db.users[s.email]) !== "approved") { delete db.sessions[m[1]]; return null; }
  return s.email;
}


// ---------- Painel do Alex: liberar/bloquear contas ----------
// Contas antigas (sem status) já nascem liberadas para ninguém ficar
// de fora; conta NOVA nasce "pending" e só entra depois que o Alex
// liberar no painel /admin. Bloquear revoga as sessões na hora.
function statusOf(user) {
  return user && (user.status === "pending" || user.status === "blocked") ? user.status : "approved";
}
const ADMIN_SALT_INICIAL = "e7187e23dc90fbedc58a38f802f4d8e0";
const ADMIN_HASH_INICIAL = "1ed1ecf29de08aa622631a37c249b3031218906a699838c212882e651f6e47ae1b1c198141ecbb9ef2fd52cbb33b04268723a97f8d7576a0688fc9013867b8ad";
const ADMIN_USUARIO = "admin"; // login fixo do painel do Alex
const adminRate = new Map();
function adminCredencial() {
  if (db.admin && db.admin.salt && db.admin.hash) return db.admin;
  return { salt: ADMIN_SALT_INICIAL, hash: ADMIN_HASH_INICIAL };
}
function adminCodigoOk(codigo) {
  if (typeof codigo !== "string" || !codigo || codigo.length > 200) return false;
  const cred = adminCredencial();
  try {
    return crypto.timingSafeEqual(
      Buffer.from(hashPassword(codigo, cred.salt), "hex"),
      Buffer.from(cred.hash, "hex"));
  } catch (e) { return false; }
}
function adminLoginOk(usuario, senha) {
  return typeof usuario === "string" && usuario.trim().toLowerCase() === ADMIN_USUARIO && adminCodigoOk(senha);
}
function adminTokenHash(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}
function adminAutenticado(req) {
  const m = /^Bearer\s+(\S+)$/.exec(req.headers.authorization || "");
  if (!m) return false;
  db.adminSessions = db.adminSessions || {};
  const s = db.adminSessions[adminTokenHash(m[1])];
  if (!s) return false;
  if (Date.now() - s.createdAt > 12 * 60 * 60 * 1000) {
    delete db.adminSessions[adminTokenHash(m[1])];
    return false;
  }
  return true;
}
function revogarSessoes(email) {
  for (const t of Object.keys(db.sessions)) {
    if (db.sessions[t] && db.sessions[t].email === email) delete db.sessions[t];
  }
}
function registrarAdmin(acao, email) {
  db.adminLog = Array.isArray(db.adminLog) ? db.adminLog : [];
  db.adminLog.unshift({ at: new Date().toISOString(), acao, email: email || null });
  db.adminLog = db.adminLog.slice(0, 100);
}


// ---------- Voz masculina suave na Bara (igual a aprovada no Oddi) ----------
// Alex aprovou a voz masculina suave pt-BR gerada no servidor do Oddi
// (2026-12-22, "A voz tá perfeita") e pediu para implantar na Bara.
// Servidor gera MP3 neural masculino via Edge TTS; o app so toca o MP3,
// sem voz do aparelho e sem fallback feminino.
const EDGE_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
/* VOZ MASCULINA SUAVE (Alex, 2026-12-22): portugues com AntonioNeural
   e voz masculina natural nativa em cada idioma de estudo. */
const VOZES_MUSE = {
  masculina: {
    "pt-BR": { voice: "pt-BR-AntonioNeural", lang: "pt-BR" },
    "en-US": { voice: "en-US-AndrewNeural", lang: "en-US" },
    "es-ES": { voice: "es-ES-AlvaroNeural", lang: "es-ES" },
    "fr-FR": { voice: "fr-FR-HenriNeural", lang: "fr-FR" },
    "it-IT": { voice: "it-IT-DiegoNeural", lang: "it-IT" },
  },
  feminina: {
    "pt-BR": { voice: "pt-BR-ThalitaMultilingualNeural", lang: "pt-BR" },
    "en-US": { voice: "en-US-AriaNeural", lang: "en-US" },
    "es-ES": { voice: "es-ES-ElviraNeural", lang: "es-ES" },
    "fr-FR": { voice: "fr-FR-DeniseNeural", lang: "fr-FR" },
    "it-IT": { voice: "it-IT-ElsaNeural", lang: "it-IT" },
  },
};
function vozesDoTipo(tipo) { return VOZES_MUSE[tipo === "feminina" ? "feminina" : "masculina"]; }
const vozCache = new Map();
const vozRate = new Map();
function vozRateOk(ip) {
  const now = Date.now();
  const arr = (vozRate.get(ip) || []).filter((t) => now - t < 60000);
  if (arr.length >= 90) { vozRate.set(ip, arr); return false; }
  arr.push(now); vozRate.set(ip, arr); return true;
}
const EDGE_K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
function edgeSecMsGec() {
  const u32 = x => x >>> 0;
  const rol16 = v => u32((v << 16) | (v >>> 16));
  const rotr = (v, n) => u32((v >>> n) | (v << (32 - n)));
  const sigma0 = v => u32(rotr(v, 7) ^ rotr(v, 18) ^ (v >>> 3));
  const sigma1 = v => u32(rotr(v, 17) ^ rotr(v, 19) ^ (v >>> 10));
  const kBloco = EDGE_K.slice(); kBloco[14] = 0xc9dc06a7;
  const rodadas = (estado, palavras, primeira) => {
    let [a, b, c, d, e, f, g, h] = estado;
    const consts = primeira === 14 ? kBloco : EDGE_K;
    for (let i = primeira; i < 64; i++) {
      const t1 = u32(h + u32(rotr(e,6) ^ rotr(e,11) ^ rotr(e,25)) +
        u32(g ^ (e & (f ^ g))) + consts[i] + palavras[i]);
      const t2 = u32(u32(rotr(a,2) ^ rotr(a,13) ^ rotr(a,22)) +
        u32((a & b) | (c & (a | b))));
      h = g; g = f; f = e; e = u32(d + t1); d = c; c = b; b = a; a = u32(t1 + t2);
    }
    return [a, b, c, d, e, f, g, h];
  };
  const expandir = (palavras, primeira) => {
    for (let i = primeira; i < 64; i++)
      palavras.push(u32(sigma1(palavras[i-2]) + palavras[i-7] +
        sigma0(palavras[i-15]) + palavras[i-16]));
  };
  let ticks = Date.now() / 1000 + 11644473600;
  ticks -= ticks % 300;
  ticks *= 1e7;
  const dados = Buffer.from(ticks.toFixed(0) + EDGE_TOKEN, "ascii");
  /* SHA-256 modificado do token (init salgado pelos 7 primeiros bytes) */
  const escala = [0xeb24bf9e,0x1558691f,0xa0c09ee2,0x0cfa32ba,0xa622ee8c,0xd1dd9491,0xc0dd25a0,0xf9e70ab6,0xf0c31573,0x7058ce4e,0x7188e606,0x00e5ab33,0xd258b060,0x72766564];
  const palavrasInit = new Array(14).fill(0);
  palavrasInit.push(dados.readUIntBE(0, 3), dados.readUInt32BE(3));
  for (let i = 16; i < 30; i++) {
    let v = escala[i - 16];
    if (i - 2 >= 14) v += i === 16 ? u32(sigma1(palavrasInit[i-2]) ^ 0x000b92c0) : sigma1(palavrasInit[i-2]);
    if (i - 7 >= 14) v += palavrasInit[i-7];
    if (i - 15 >= 14) v += i === 29 ? u32(sigma0(palavrasInit[i-15]) ^ 0x059c0b80) : sigma0(palavrasInit[i-15]);
    palavrasInit.push(u32(v));
  }
  palavrasInit.push(u32(sigma1(palavrasInit[28]) + palavrasInit[23] +
    sigma0(palavrasInit[15]) + palavrasInit[14] + 0xc9dc06a7 - EDGE_K[14]));
  expandir(palavrasInit, 31);
  const inicial = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
  const estadoBase = [0xfd9fbea2,0x91243ce7,0xbe499094,0xcd2e1e0a,0x6c006f49,0x04bd35ab,0xfeb0a7e4,0x03effbd2];
  let estado = inicial.map((x, i) => u32(x + rodadas(estadoBase, palavrasInit, 14)[i]));
  const comprimento = 57 + dados.length;
  const zeros = ((55 - comprimento) % 64 + 64) % 64;
  const fimLen = Buffer.alloc(8); fimLen.writeBigUInt64BE(BigInt(comprimento * 8));
  const padded = Buffer.concat([dados.subarray(7), Buffer.from([0x80]), Buffer.alloc(zeros), fimLen]);
  for (let off = 0; off < padded.length; off += 64) {
    const palavras = [];
    for (let i = 0; i < 16; i++) palavras.push(padded.readUInt32BE(off + i * 4));
    expandir(palavras, 16);
    const trabalho = rodadas(estado, palavras, 0);
    estado = estado.map((x, i) => u32(x + trabalho[i]));
  }
  const digest = Buffer.alloc(32);
  estado.forEach((x, i) => digest.writeUInt32BE(x, i * 4));
  /* CS64 sobre os mesmos dados */
  const chaveA = u32(digest.readUInt32LE(0) | 1);
  const chaveB = u32(digest.readUInt32LE(4) | 1);
  const fatores = [u32(Math.imul(chaveA, 0x82893933)), u32(Math.imul(chaveB, 0x82893933))];
  const coef = [[0xe82e91b1,0xb32700d0],[0x44de24c6,0x88dff51d],[0x3beb65bc,0x29514038],[0xc89c5933,0xb328cbdf],[0x8d1ec211,0xd405b4d5],[0x314ef5d5,0x26e55f3c],[0xe92491b1,0x607801c6],[0xf0a5b9d5,0x82b2c1fb],[0x06064cf3,0xfa51a3da],[0xda79fa60,0x207cc464],[0xbed20560,0x3c3c74f3],[0x89f9c9f8,0xd2d14b61],[0x35fa38c6,0xbb04a2c1],[0xcb49e3c6,0xc5626167]];
  const termos = coef.map(([c], i) => u32(Math.imul(c, fatores[i % 2])));
  const desloc = coef.map(([, o]) => o);
  const bruto = Buffer.concat([Buffer.from([0]), dados]);
  const cheio = Buffer.concat([bruto, Buffer.alloc((4 - (bruto.length % 4)) % 4)]);
  const palavras = [];
  for (let i = 0; i < cheio.length; i += 4) palavras.push(cheio.readUInt32LE(i));
  if (palavras.length % 2) palavras.push(0);
  palavras.forEach((palavra, i) => {
    let termo = Math.imul(palavra, i % 2 === 0 ? chaveA : chaveB);
    let offset = Math.imul(rol16(palavra), i % 2 === 0 ? 0xef0569fb : 0xc31713db);
    if (i === 0) { termo += Math.imul(0xf2f90b1a, fatores[0]); offset += 0x0b1a0000; }
    termos.push(u32(termo)); desloc.push(u32(offset));
  });
  let swapAcc = 0, swapLast = 0, est = 0, acc = 0;
  for (let i = 0; i < termos.length; i += 2) {
    const x = termos[i], y = termos[i + 1];
    let t = rol16(u32(desloc[i] + x));
    let q = u32(Math.imul(t, 0x76f50f34));
    swapAcc = u32(swapAcc + u32(Math.imul(rol16(q), 0xc3efea97) + q));
    t = rol16(u32(desloc[i + 1] + y));
    q = u32(Math.imul(t, 0x1881ce3c));
    swapLast = u32(Math.imul(rol16(q), 0x35bd1ec9) + q);
    swapAcc = u32(swapAcc + swapLast);
    est = u32(Math.imul(est, chaveA) + x);
    est = u32(Math.imul(rol16(est), 0xcf98b111));
    est = u32(Math.imul(rol16(est), 0x87085b9f));
    est = u32(Math.imul(rol16(est), 0x12ceb96d));
    est = u32(Math.imul(rol16(est), 0x257e1d83));
    acc = u32(acc + est);
    t = u32(Math.imul(est, chaveB) + y);
    t = u32(Math.imul(rol16(t), 0xa27416f5));
    t = u32(Math.imul(rol16(t), 0xd38396ff));
    est = u32(Math.imul(rol16(u32(Math.imul(rol16(t), 0x7c932b89))), 0xbfa49f69));
    acc = u32(acc + est);
  }
  const cs = Buffer.alloc(8);
  cs.writeUInt32LE(u32(swapLast ^ est), 0);
  cs.writeUInt32LE(u32(swapAcc ^ acc), 4);
  return cs.toString("hex").toUpperCase() + "-" + digest.toString("hex").toUpperCase();
}
function edgeFrameTexto(texto) {
  const dados = Buffer.from(texto, "utf8");
  const mascara = crypto.randomBytes(4);
  let cab;
  if (dados.length < 126) { cab = Buffer.alloc(2); cab[1] = 0x80 | dados.length; }
  else { cab = Buffer.alloc(4); cab[1] = 0x80 | 126; cab.writeUInt16BE(dados.length, 2); }
  cab[0] = 0x81;
  const mascarado = Buffer.alloc(dados.length);
  for (let i = 0; i < dados.length; i++) mascarado[i] = dados[i] ^ mascara[i % 4];
  return Buffer.concat([cab, mascara, mascarado]);
}
function edgeConectar() {
  return new Promise((resolve, reject) => {
    const host = "speech.platform.bing.com";
    const opcoesTls = { servername: host };
    if (process.env.SSL_CERT_FILE) {
      try { opcoesTls.ca = fs.readFileSync(process.env.SSL_CERT_FILE); } catch {}
    }
    const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || "";
    if (!proxyUrl) {
      const seguro = tls.connect(Object.assign({ host, port: 443 }, opcoesTls),
        () => resolve({ socket: seguro, resto: Buffer.alloc(0) }));
      seguro.on("error", reject);
      return;
    }
    let proxy;
    try { proxy = new URL(proxyUrl); } catch { return reject(new Error("Proxy de saída inválido.")); }
    const sock = net.connect(Number(proxy.port) || 3128, proxy.hostname, () => {
      const auth = proxy.username
        ? "\r\nProxy-Authorization: Basic " + Buffer.from(
            decodeURIComponent(proxy.username) + ":" +
            decodeURIComponent(proxy.password || "")).toString("base64")
        : "";
      sock.write("CONNECT " + host + ":443 HTTP/1.1\r\nHost: " + host + ":443" + auth + "\r\n\r\n");
    });
    let pre = Buffer.alloc(0);
    sock.on("error", reject);
    sock.on("data", function aoPre(chunk) {
      pre = Buffer.concat([pre, chunk]);
      const fim = pre.indexOf("\r\n\r\n");
      if (fim < 0) return;
      sock.removeListener("data", aoPre);
      if (!/^HTTP\/1\.[01] 200/.test(pre.toString("utf8", 0, fim)))
        return reject(new Error("O proxy recusou a conexão com o serviço de voz."));
      const resto = pre.subarray(fim + 4);
      const seguro = tls.connect(Object.assign({ socket: sock }, opcoesTls),
        () => resolve({ socket: seguro, resto }));
      seguro.on("error", reject);
    });
  });
}
async function gerarAudioVoz(texto, lang, rate, tipo) {
  const limpo = String(texto || "").trim();
  if (!limpo) throw new Error("Escreva a mensagem primeiro.");
  if (limpo.length > 600) throw new Error("Texto longo demais para a voz.");
  const vozes = vozesDoTipo(tipo);
  const vozInfo = vozes[lang] || vozes["pt-BR"];
  const pct = Math.round(((Math.max(0.5, Math.min(1.5, Number(rate)||0.95))) - 1) * 100);
  const rateTxt = (pct>=0?"+":"") + pct + "%";
  const { socket, resto } = await edgeConectar();
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID().replace(/-/g, "");
    let buf = resto, upgradeOk = false, terminou = false;
    const partes = [];
    const timer = setTimeout(() => falhar(new Error(
      "O serviço de voz demorou demais e não respondeu. Tente de novo.")), 12000);
    function falhar(e) {
      if (terminou) return;
      terminou = true; clearTimeout(timer); socket.destroy();
      reject(e);
    }
    function pronto() {
      if (terminou) return;
      terminou = true; clearTimeout(timer); socket.destroy();
      const audio = Buffer.concat(partes);
      if (!audio.length)
        return reject(new Error("O serviço de voz não devolveu áudio."));
      resolve(audio);
    }
    socket.on("error", e => falhar(new Error(
      "Não consegui falar com o serviço de voz (" + e.message + "). ")));
    socket.on("close", () => { if (!terminou) partes.length ? pronto() :
      falhar(new Error("O serviço de voz fechou sem mandar áudio. ")); });
    socket.write(
      "GET /consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=" + EDGE_TOKEN +
      "&Sec-MS-GEC=" + edgeSecMsGec() +
      "&Sec-MS-GEC-Version=2-143.0.3650.75&ConnectionId=" + id + " HTTP/1.1\r\n" +
      "Host: speech.platform.bing.com\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      "Sec-WebSocket-Key: " + crypto.randomBytes(16).toString("base64") + "\r\n" +
      "Sec-WebSocket-Version: 13\r\n" +
      "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0\r\n" +
      "Origin: chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold\r\n" +
      "Pragma: no-cache\r\nCache-Control: no-cache\r\n" +
      "Accept-Encoding: gzip, deflate, br, zstd\r\nAccept-Language: en-US,en;q=0.9\r\n" +
      "Cookie: muid=" + crypto.randomBytes(16).toString("hex").toUpperCase() + ";\r\n\r\n");
    const escXml = s => s.replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    socket.on("data", chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgradeOk) {
        const fim = buf.indexOf("\r\n\r\n");
        if (fim < 0) return;
        const cabecalho = buf.toString("utf8", 0, fim);
        if (!/^HTTP\/1\.[01] 101/.test(cabecalho))
          return falhar(new Error("O serviço de voz recusou a conexão (" +
            (cabecalho.split("\r\n")[0] || "sem resposta") + "). "));
        upgradeOk = true;
        buf = buf.subarray(fim + 4);
        socket.write(edgeFrameTexto(
          "X-Timestamp:" + new Date().toISOString() + "\r\n" +
          "Content-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n" +
          JSON.stringify({ context: { synthesis: { audio: {
            metadataoptions: { sentenceBoundaryEnabled: "false", wordBoundaryEnabled: "true" },
            outputFormat: "audio-24khz-48kbitrate-mono-mp3" } } } })));
        socket.write(edgeFrameTexto(
          "X-RequestId:" + id + "\r\nContent-Type:application/ssml+xml\r\n" +
          "X-Timestamp:" + new Date().toISOString() + "Z\r\nPath:ssml\r\n\r\n" +
          "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='" + vozInfo.lang + "'>" +
          "<voice name='" + vozInfo.voice + "'><prosody pitch='+0Hz' rate='" + rateTxt + "' volume='+0%'>" +
          escXml(limpo) + "</prosody></voice></speak>"));
      }
      while (buf.length >= 2) {
        const op = buf[0] & 0x0f;
        let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (op === 2) {
          if (payload.length < 2) continue;
          const hlen = payload.readUInt16BE(0);
          if (/Path:audio/.test(payload.toString("utf8", 2, 2 + hlen)))
            partes.push(payload.subarray(2 + hlen));
        } else if (op === 1 && /Path:turn\.end/.test(payload.toString("utf8"))) {
          return pronto();
        } else if (op === 8) {
          return partes.length ? pronto() :
            falhar(new Error("O serviço de voz fechou sem mandar áudio. "));
        }
      }
    });
  });
}

const vozEmAndamento = new Map();
async function audioVozMuse(texto, lang, rate, tipo) {
  const tipoOk = tipo === "feminina" ? "feminina" : "masculina";
  const chave = tipoOk + "|" + (vozesDoTipo(tipoOk)[lang] ? lang : "pt-BR") + "|" + (Number(rate)||0.95) + "|" + texto;
  if (vozCache.has(chave)) { const a = vozCache.get(chave); vozCache.delete(chave); vozCache.set(chave, a); return a; }
  if (vozEmAndamento.has(chave)) return vozEmAndamento.get(chave);
  const trabalho = (async () => {
    let ultimoErro = null;
    for (let tentativa = 1; tentativa <= 3; tentativa++) {
      try {
        const audio = await gerarAudioVoz(texto, lang, rate, tipoOk);
        vozCache.set(chave, audio);
        while (vozCache.size > 200) vozCache.delete(vozCache.keys().next().value);
        return audio;
      } catch (e) {
        ultimoErro = e;
        if (tentativa < 3) await new Promise(r => setTimeout(r, tentativa * 200));
      }
    }
    throw ultimoErro;
  })();
  vozEmAndamento.set(chave, trabalho);
  try { return await trabalho; } finally { vozEmAndamento.delete(chave); }
}

// ---------- CORS ----------
// O aplicativo carrega a página de um arquivo local (file://) e chama a
// API do Railway de outra origem. Sem estes cabeçalhos o navegador do
// aplicativo bloqueia a resposta (o preflight OPTIONS falha e o POST
// nunca entrega o JSON), e a Bara cai sempre no modo guiado. Por isso
// TODAS as respostas — sucesso e erro (503/502/429/401/404) — levam
// Access-Control-Allow-Origin: *.
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-App-Version",
};

// ---------- HTTP ----------
function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    ...CORS_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > (limit || 1e6)) req.destroy(); });
    req.on("end", () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(new Error("JSON inválido")); }
    });
    req.on("error", reject);
  });
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon" };

function serveStatic(req, res) {
  let urlPath = decodeURIComponent(req.url.split("?")[0]);
  if (urlPath === "/") urlPath = "/index.html";
  if (urlPath === "/admin" || urlPath === "/admin/") urlPath = "/admin.html";
  const file = path.normalize(path.join(PUBLIC_DIR, urlPath));
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { ...CORS_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Não encontrado");
  }
  res.writeHead(200, { ...CORS_HEADERS, "Content-Type": MIME[path.extname(file)] || "application/octet-stream", ...(path.extname(file) === ".html" ? { "Cache-Control": "no-store" } : {}) });
  fs.createReadStream(file).pipe(res);
}

async function handleApi(req, res) {
  const url = req.url.split("?")[0];
  try {
    if (req.method === "GET" && url === "/health") return send(res, 200, { ok: true, voz: "escolha-masculina-ou-feminina", conversa: "pessoa-livre", microfone: "web-gravacao-transcricao", saudacao: "ola-tudo-bom-estudos", estudo: "ingles-matematica-completos", versao: "4.6", liberacao: "equipe", hora: "hora-certa-falada", lembrete: "5-minutos-sem-estudar", build: "bara-v46-travou-burra-sem-generico-rapido", antigas_sem_conta: "bloqueadas", whatsapp_liberacao: "link-externo-sem-numero", espera: "fala-completa", niveis: "basico-medio-avancado", matematica_niveis: "basico-medio-avancado", painel: "admin-contas", login: "admin", entrada: "microfone-sem-cobrir", escuta: "todas-paginas", microfone_unico: "um-por-tela", voz_fixa: "escolha-masculina-feminina-servidor-mp3", boca: "volume-real-do-audio", escrita: "karaoke-palavra-acima-sem-caixa-branca", personagem: "capivara-v34-aprovada", cores: "natural-sempre", interrupcao: "voz-ou-microfone-toque-tela-nao-para", velocidade: "conversa-comum-na-hora-ia-sem-pensar" });

    // Antigas sem conta bloqueadas (Alex 2026-12-20): as novas
    // (Bara v3.4 / Luna v4.8, perfeitas, sem mexer) mandam o token
    // da conta liberada. Sem conta liberada, conversa/voz/ouvir
    // param — versão antiga aberta sem conta não usa a Bara.
    if (url === "/api/chat" || url === "/api/voz" || url === "/api/ouvir") {
      if (!authEmail(req)) return send(res, 401, { error: "Entre com sua conta liberada para usar a Bara. Se ainda não tem a nova, baixe aqui: https://radiooliveira2015.com.br/Bara.apk?v=4.6", conta_necessaria: true, download: "https://radiooliveira2015.com.br/Bara.apk?v=4.6" });
    }

    if (req.method === "GET" && url === "/api/ranking") {
      const ranking = Object.values(db.progress).filter((p) => db.users[p.email] && statusOf(db.users[p.email]) === "approved")
        .map((p) => {
          return { name: firstName((db.users[p.email] || {}).name || p.email), xp: p.xp || 0, coins: p.coins || 0, askDone: p.askDone || 0, talkDone: p.talkDone || 0, level: p.level || null };
        })
        .sort((a, b) => b.xp - a.xp).slice(0, 10);
      return send(res, 200, { ranking });
    }

    if (req.method === "POST" && url === "/api/register") {
      const { name, email, password, gender } = await readBody(req);
      const em = String(email || "").trim().toLowerCase();
      if (!name || String(name).trim().length < 2) return send(res, 400, { error: "Digite seu nome (pelo menos 2 letras)." });
      if (!EMAIL_RE.test(em)) return send(res, 400, { error: "Digite um e-mail válido." });
      if (!passwordValid(password)) return send(res, 400, { error: "A senha precisa de pelo menos 8 caracteres, com maiúscula, minúscula e número." });
      if (db.users[em]) return send(res, 409, { error: "Este e-mail já tem uma conta. Tente entrar." });
      const salt = newSalt();
      const user = { name: String(name).trim(), email: em, salt, hash: hashPassword(password, salt), gender: validGender(gender), createdAt: new Date().toISOString(), status: ["radiooliveira2014@gmail.com", "lexcine2022@gmail.com"].includes(em) ? "approved" : "pending" };
      db.users[em] = user;
      db.progress[em] = { ...DEFAULT_PROGRESS, gender: user.gender, email: em, updatedAt: new Date().toISOString() };
      await saveDb();
      if (user.status === "approved") {
        const token = newToken();
        db.sessions[token] = { email: em, createdAt: Date.now() };
        await saveDb();
        return send(res, 201, { token, user: publicUser(user), progress: cleanProgress(db.progress[em]) });
      }
      return send(res, 202, { pending: true, user: publicUser(user),
        message: "Conta criada! Agora é só aguardar a equipe liberar seu acesso. Para pedir a liberação, toque no botão do WhatsApp abaixo. Depois é só entrar com seu e-mail e senha." });
    }

    if (req.method === "POST" && url === "/api/login") {
      const { email, password } = await readBody(req);
      const em = String(email || "").trim().toLowerCase();
      const user = db.users[em];
      // Resposta genérica para não revelar se o e-mail existe.
      if (!user || typeof password !== "string" ||
          crypto.timingSafeEqual(Buffer.from(hashPassword(password, user.salt), "hex"), Buffer.from(user.hash, "hex")) === false) {
        return send(res, 401, { error: "E-mail ou senha incorretos. Confira e tente de novo." });
      }
      if (statusOf(user) === "pending") {
        return send(res, 403, { status: "pending", error: "Sua conta está aguardando a equipe liberar. Toque no botão do WhatsApp abaixo para pedir a liberação." });
      }
      if (statusOf(user) === "blocked") {
        return send(res, 403, { status: "blocked", error: "Esta conta está bloqueada. Toque no botão do WhatsApp abaixo para falar com a equipe." });
      }
      const token = newToken();
      db.sessions[token] = { email: em, createdAt: Date.now() };
      await saveDb();
      return send(res, 200, { token, user: publicUser(user), progress: cleanProgress(db.progress[em]) });
    }


    // ---------- Painel do Alex (/admin) ----------
    if (req.method === "POST" && url === "/api/admin/login") {
      const ip = (req.socket && req.socket.remoteAddress) || "unknown";
      if (!rateOk(adminRate, ip, 8)) return send(res, 429, { error: "Muitas tentativas. Espera um minuto e tenta de novo." });
      const body = await readBody(req);
      if (!adminLoginOk(body.username, body.password)) return send(res, 401, { error: "Usuário ou senha incorretos." });
      const token = newToken();
      db.adminSessions = db.adminSessions || {};
      db.adminSessions[adminTokenHash(token)] = { createdAt: Date.now() };
      await saveDb();
      return send(res, 200, { ok: true, token, username: ADMIN_USUARIO });
    }
    if (url.startsWith("/api/admin/")) {
      if (!adminAutenticado(req)) return send(res, 401, { error: "Entre no painel primeiro." });
      if (req.method === "GET" && url === "/api/admin/users") {
        const users = Object.values(db.users).map((u) => {
          const p = db.progress[u.email] || {};
          return { name: u.name, email: u.email, gender: validGender(u.gender),
            createdAt: u.createdAt, status: statusOf(u),
            xp: p.xp || 0, coins: p.coins || 0, updatedAt: p.updatedAt || null };
        }).sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
        return send(res, 200, { users });
      }
      if (req.method === "POST" && url === "/api/admin/users/status") {
        const body = await readBody(req);
        const em = String(body.email || "").trim().toLowerCase();
        const status = body.status;
        if (!db.users[em]) return send(res, 404, { error: "Conta não encontrada." });
        if (!["approved", "pending", "blocked"].includes(status)) return send(res, 400, { error: "Situação inválida." });
        db.users[em].status = status;
        db.users[em].statusAt = new Date().toISOString();
        if (status !== "approved") revogarSessoes(em);
        registrarAdmin(status === "approved" ? "liberou" : status === "blocked" ? "bloqueou" : "voltou-pendente", em);
        await saveDb();
        return send(res, 200, { ok: true, email: em, status });
      }
      if (req.method === "POST" && url === "/api/admin/users/delete") {
        const body = await readBody(req);
        const em = String(body.email || "").trim().toLowerCase();
        if (!db.users[em]) return send(res, 404, { error: "Conta não encontrada." });
        delete db.users[em];
        delete db.progress[em];
        revogarSessoes(em);
        registrarAdmin("excluiu", em);
        await saveDb();
        return send(res, 200, { ok: true, email: em });
      }
      if (req.method === "POST" && url === "/api/admin/password") {
        const body = await readBody(req);
        if (!adminCodigoOk(body.current)) return send(res, 401, { error: "Senha atual incorreta." });
        if (!passwordValid(body.next)) return send(res, 400, { error: "A nova senha precisa de pelo menos 8 caracteres, com maiúscula, minúscula e número." });
        const novoSalt = newSalt();
        db.admin = { salt: novoSalt, hash: hashPassword(body.next, novoSalt), changedAt: new Date().toISOString() };
        const atual = adminTokenHash((req.headers.authorization || "").replace(/^Bearer\s+/, ""));
        for (const t of Object.keys(db.adminSessions || {})) {
          if (t !== atual) delete db.adminSessions[t];
        }
        registrarAdmin("trocou-senha-painel", null);
        await saveDb();
        return send(res, 200, { ok: true });
      }
      if (req.method === "POST" && url === "/api/admin/logout") {
        const token = (req.headers.authorization || "").replace(/^Bearer\s+/, "");
        if (db.adminSessions) delete db.adminSessions[adminTokenHash(token)];
        await saveDb();
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: "Rota do painel não encontrada." });
    }

    // ---------- Voz masculina suave (MP3 do servidor) ----------
    if (req.method === "POST" && url === "/api/voz") {
      const ip = (req.socket && req.socket.remoteAddress) || "unknown";
      if (!vozRateOk(ip)) return send(res, 429, { error: "Muitas falas de uma vez." });
      const body = await readBody(req);
      const texto = String(body.text || "").trim().slice(0, 600);
      if (!texto) return send(res, 400, { error: "Texto vazio." });
      const lang = vozesDoTipo(body.voz)[body.lang] ? body.lang : "pt-BR";
      try {
        const audio = await audioVozMuse(texto, lang, body.rate, body.voz);
        res.writeHead(200, { ...CORS_HEADERS, "Content-Type": "audio/mpeg", "Content-Length": audio.length, "Cache-Control": "public, max-age=86400" });
        return res.end(audio);
      } catch (e) {
        return send(res, 502, { error: "Voz indisponível agora." });
      }
    }

    // ---------- Microfone web: gravação + transcrição ----------
    // No navegador do celular (principalmente dentro de outro app) o
    // SpeechRecognition pode não existir ou ser bloqueado. A página
    // grava com getUserMedia/MediaRecorder e manda o áudio aqui; o
    // Gemini transcreve exatamente o que foi falado.
    if (req.method === "POST" && url === "/api/ouvir") {
      if (!GEMINI_API_KEY) return send(res, 503, { error: "Transcrição não configurada no servidor." });
      const ip = (req.socket && req.socket.remoteAddress) || "unknown";
      if (!ouvirRateOk(ip)) return send(res, 429, { error: "Muitas falas de uma vez — espera um pouquinho." });
      const body = await readBody(req, 4e6);
      const audio = String(body.audio || "");
      const mime = String(body.mime || "audio/webm").split(";")[0];
      if (!audio || audio.length > 3.5e6) return send(res, 400, { error: "Áudio vazio ou grande demais." });
      if (!/^audio\/(webm|ogg|mp4|mpeg|wav|x-m4a|aac)$/.test(mime)) return send(res, 400, { error: "Formato de áudio não aceito." });
      const lang = ["pt-BR","en-US","es-ES","fr-FR","it-IT"].includes(body.lang) ? body.lang : "pt-BR";
      let lastErr = null;
      for (const model of GEMINI_MODELS) {
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 5000); /* v2.5: transcrição não pode travar 20s */
          const r = await fetch(geminiUrl(model), {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
            body: JSON.stringify({
              contents: [{ role: "user", parts: [
                { text: "Transcreva o que a pessoa falou neste áudio. Idioma indicado: " + lang + ". Responda SOMENTE com a transcrição, sem aspas e sem comentários. Se não houver fala, responda vazio." },
                { inlineData: { mimeType: mime, data: audio } },
              ]}],
              generationConfig: { temperature: 0, maxOutputTokens: 100, thinkingConfig: { thinkingBudget: 0 } },
            }),
            signal: ctrl.signal,
          });
          clearTimeout(timer);
          if (!r.ok) { lastErr = new Error("gemini " + r.status); continue; }
          const data = await r.json();
          const text = data && data.candidates && data.candidates[0] && data.candidates[0].content &&
            data.candidates[0].content.parts && data.candidates[0].content.parts.map((p) => p.text || "").join("").trim();
          return send(res, 200, { ok: true, text: String(text || "").slice(0, 600) });
        } catch (e) { lastErr = e; }
      }
      console.error("[ouvir] transcrição falhou: " + redactKey(lastErr && lastErr.message ? lastErr.message : String(lastErr)).slice(0, 200));
      return send(res, 502, { error: "Não consegui transcrever agora — tenta de novo." });
    }

    // ---------- IA da Bara (não exige login; a conversa é do app) ----------
    if (req.method === "POST" && url === "/api/chat") {
      const ip = (req.socket && req.socket.remoteAddress) || "unknown";
      if (!chatRateOk(ip)) {
        return send(res, 429, { error: "A Bara está recebendo muitas mensagens de uma vez — espera um pouquinho e fala de novo." });
      }
      const body = await readBody(req);
      const message = String(body.message || "").trim().slice(0, CHAT_MAX_MSG);
      if (!message) return send(res, 400, { error: "Escreva ou fale alguma coisa para a Bara responder." });
      const lang = ["en", "es", "fr", "it"].includes(body.lang) ? body.lang : "en";
      const userName = firstName(String(body.userName || "Alex").slice(0, 40));
      const gender = validGender(body.gender);
      const fast = fastRelevantReply(message, lang, userName, body.history || []);
      if (!fast && !GEMINI_API_KEY) {
        return send(res, 503, { aiConfigured: false, error: "A IA da Bara ainda não foi configurada. Peça ao Alex para colocar a chave do Gemini no Railway (Variables > GEMINI_API_KEY) — enquanto isso, a Bara continua no modo guiado." });
      }
      const result = fast || await callGemini({
        message, lang,
        history: body.history || [],
        userName,
        heavy: body.heavy === true,
        gender,
        spokenLang: body.spokenLang || null,
        nivel: validNivel(body.nivel),
        nivelMatematica: validNivel(body.nivelMatematica),
      });
      if (result.error === "timeout") return send(res, 502, { error: "A IA da Bara demorou demais para responder — tenta de novo." });
      if (result.error === "badkey") return send(res, 502, { error: "A chave da IA não foi aceita pelo Google — precisa conferir a chave no Railway (Variables > GEMINI_API_KEY)." });
      if (result.error === "notfound") return send(res, 502, { error: "Os modelos de IA tentados não foram encontrados pelo Google. Tenta de novo, e se continuar, avisa para conferir os modelos no servidor." });
      if (result.error === "busy") return send(res, 502, { error: "A IA da Bara atingiu o limite de uso gratuito agora — espera um pouquinho e tenta de novo." });
      if (result.error) return send(res, 502, { error: "O Google devolveu um erro agora — tenta de novo daqui a pouco. Se continuar, confere o log do servidor no Railway (Deployments > Logs)." });
      /* Genérico da IA nunca vai para a tela: "Very good/Tell me more/
         me conta mais" como resposta a pergunta/frustração era o erro
         das fotos. Troca por desculpa honesta e específica. */
      const genericAi = /very good|keep talking|tell me more|me conta mais|legal! me conta|que interessante! me conta/i.test(String(result.reply_pt || "") + " " + String(result.reply_lang || ""));
      const askedSomething = /\?|\b(qual|quais|quando|onde|quem|por ?que|como|quanto|quantos|sabe|travou|burra|burro)\b/.test(normalizeChatText(message));
      if (genericAi && askedSomething) {
        result.reply_pt = "Desculpa, " + userName + ", não consegui responder isso direito agora e não vou fingir com elogio genérico. Me fala de novo de outro jeito que eu respondo certo.";
        result.reply_lang = { en: "Sorry, I couldn't answer that right. Tell me again another way?", es: "Perdón, no pude responder eso bien. ¿Me lo dices de otra forma?", fr: "Pardon, je n'ai pas bien répondu. Tu me le redis autrement ?", it: "Scusa, non ho risposto bene. Me lo ridici in un altro modo?" }[lang] || "Sorry, I couldn't answer that right. Tell me again another way?";
        result.correction = null;
      }
      /* v2.5 velocidade: já começa a gerar a voz fixa da resposta enquanto
         ela viaja para o celular; quando o app pedir /api/voz, entra na
         mesma geração (deduplicada) ou pega do cache — sem trocar a voz. */
      const langTts = { en: "en-US", es: "es-ES", fr: "fr-FR", it: "it-IT" }[lang] || "en-US";
      const rateCliente = Number(body.rate) || undefined;
      if (result.reply_pt) audioVozMuse(String(result.reply_pt).slice(0,600), "pt-BR", rateCliente, body.voz).catch(() => {});
      if (result.reply_lang && result.reply_lang !== result.reply_pt) audioVozMuse(String(result.reply_lang).slice(0,600), langTts, rateCliente, body.voz).catch(() => {});
      if (result.correction) audioVozMuse(String(result.correction).slice(0,600), langTts, rateCliente, body.voz).catch(() => {});
      return send(res, 200, { aiConfigured: true, reply_pt: result.reply_pt, reply_lang: result.reply_lang, correction: result.correction });
    }

    // Rotas com token:
    const email = authEmail(req);
    if (!email) return send(res, 401, { error: "Faça login para continuar." });

    if (req.method === "POST" && url === "/api/logout") {
      const token = (req.headers.authorization || "").replace(/^Bearer\s+/, "");
      delete db.sessions[token];
      await saveDb();
      return send(res, 200, { ok: true });
    }
    if (req.method === "GET" && url === "/api/me") {
      return send(res, 200, { user: publicUser(db.users[email]), progress: cleanProgress(db.progress[email]) });
    }
    if (req.method === "POST" && url === "/api/progress") {
      const body = await readBody(req);
      const merged = cleanProgress({ ...(db.progress[email] || {}), ...(body.progress || body) });
      merged.email = email;
      merged.updatedAt = new Date().toISOString();
      db.progress[email] = merged;
      await saveDb();
      return send(res, 200, { progress: merged });
    }
    return send(res, 404, { error: "Rota não encontrada." });
  } catch (e) {
    console.error(e);
    return send(res, 400, { error: e.message || "Requisição inválida." });
  }
}

loadDb();
const server = http.createServer((req, res) => {
  // Preflight CORS: o navegador do aplicativo manda OPTIONS antes do
  // POST com Content-Type: application/json. Responde 204 com os
  // cabeçalhos CORS e sem corpo — antes de qualquer rota ou login.
  if (req.method === "OPTIONS") {
    res.writeHead(204, { ...CORS_HEADERS, "Content-Length": "0" });
    return res.end();
  }
  if (req.url.startsWith("/api/") || req.url === "/health") return handleApi(req, res);
  if (req.method === "GET") return serveStatic(req, res);
  res.writeHead(405, { ...CORS_HEADERS, "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Método não permitido." }));
});
server.listen(PORT, HOST, () => {
  console.log(`Bara rodando em http://${HOST}:${PORT} (banco em ${DATA_FILE})`);
});
