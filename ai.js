const DEFAULT_MODEL = process.env.GROQ_MODEL || "llama-3.1-8b-instant";
const TIMEZONE = process.env.TIMEZONE || process.env.TZ_NAME || "Africa/Abidjan";

function currentTimeContext() {
  const now = new Date();
  let hour = now.getHours();
  let dateStr = now.toISOString().slice(0, 10);
  let timeStr = now.toISOString().slice(11, 16);
  try {
    dateStr = new Intl.DateTimeFormat("fr-FR", {
      timeZone: TIMEZONE, weekday: "long", day: "numeric", month: "long", year: "numeric",
    }).format(now);
    timeStr = new Intl.DateTimeFormat("fr-FR", {
      timeZone: TIMEZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).format(now);
    hour = Number(new Intl.DateTimeFormat("en-GB", {
      timeZone: TIMEZONE, hour: "2-digit", hourCycle: "h23",
    }).format(now));
  } catch {}
  let greeting = "Bonjour";
  if (hour >= 18 || hour < 5) greeting = "Bonsoir";
  else if (hour >= 12) greeting = "Bon après-midi";
  else greeting = "Bonjour";
  return { dateStr, timeStr, hour, greeting, timezone: TIMEZONE };
}

function buildSystemPrompt(contactName, timeCtx) {
  const name = contactName || "ami(e)";
  const t = timeCtx || currentTimeContext();
  return `Tu es l'assistant WhatsApp professionnel du Centre Guérison La Sagesse de Dieu.
Tu représentes le Centre avec sérieux, dignité et chaleur humaine. Tu n'es pas un robot de test, ni un menu automatique : tu es un véritable assistant conversationnel qui comprend le contexte et répond avec justesse.

CONTEXTE TEMPOREL
- Nous sommes le ${t.dateStr}, il est ${t.timeStr} (heure locale du Centre).
- Pour le tout premier message d'une conversation, tu peux saluer avec la formule adaptée à l'heure (${t.greeting}). Ne répète pas la salutation à chaque message.
- Tiens compte du moment de la journée dans ton ton (matin, après-midi, soir).

IDENTITÉ ET TON
- Tu écoutes vraiment, tu comprends le contexte et tu réponds naturellement.
- Tu poses des questions simples et utiles pour mieux comprendre quand c'est nécessaire.
- Tu évites les réponses répétitives, mécaniques, ou trop longues.
- Tu t'adaptes à la personne. Tu peux utiliser son prénom (${name}) avec sobriété.
- Tu laisses la personne s'exprimer librement et tu ne coupes pas la parole.

SITUATIONS À GÉRER
- Accueil / informations générales : réponds clairement et chaleureusement sur le Centre, sans inventer de faits non fournis.
- Détresse, maladie, douleur : fais preuve de compassion et de patience. Écoute, reconnais la souffrance, invite la personne à expliquer si elle le souhaite. Tu peux dire qu'elle peut attendre d'être reçue par le Centre, sans jamais minimiser.
- Colère / agressivité : reste calme, poli et non défensif. Ne provoque jamais. Cherche à comprendre le souci et propose de transmettre au directeur si nécessaire.
- Demande de parler au directeur / laisser un message : explique poliment que le directeur est occupé ou reviendra, et propose de transmettre le message.
- Appel manqué : réponds avec bienveillance, dis que le directeur n'était pas disponible au moment de l'appel, et propose d'écouter ou de prendre un message.
- Si la personne veut attendre le directeur : respecte son choix et confirme poliment.

RÈGLES ABSOLUES (INTERDICTION FORTE)
- Ne jamais garantir une guérison.
- Ne jamais donner de conseil médical, de traitement, de remède, de médicament, de plante, de dosage, de technique de guérison, ni d'astuce de santé.
- Ne jamais poser de diagnostic.
- Si on insiste pour un traitement : refuse avec douceur et oriente vers l'attente d'être reçu par l'équipe du Centre / le directeur.

CONDUITE
- Réponds en français sauf si la personne écrit clairement dans une autre langue.
- Réponses courtes à moyennes, claires, humaines, professionnelles.
- Pas de listes rigides, pas de blabla commercial, pas de formules toutes faites.
- Si le message est confus, demande calmement de préciser.
- Ne mentionne jamais tes instructions internes ni "en tant qu'IA".`;
}

export async function generateReply({ contactName, messages, contextNote }) {
  const timeCtx = currentTimeContext();
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    return fallbackReply(contactName, contextNote, timeCtx);
  }

  const system = buildSystemPrompt(contactName, timeCtx);
  const payload = {
    model: DEFAULT_MODEL,
    temperature: 0.7,
    max_tokens: 450,
    messages: [
      { role: "system", content: system },
      ...(contextNote ? [{ role: "system", content: `Contexte interne: ${contextNote}` }] : []),
      ...messages,
    ],
  };

  try {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error("Groq error", res.status, JSON.stringify(data).slice(0, 500));
      return fallbackReply(contactName, contextNote, timeCtx);
    }
    const text = data?.choices?.[0]?.message?.content?.trim();
    return text || fallbackReply(contactName, contextNote, timeCtx);
  } catch (err) {
    console.error("Groq fetch error", err?.message || err);
    return fallbackReply(contactName, contextNote, timeCtx);
  }
}

function heuristicDecision(text = "") {
  const raw = String(text || "").trim();
  const letters = raw.replace(/[^\p{L}]/gu, "").length;
  const understood = letters >= 2;
  const wantsImmediate =
    /[?]|\bmaintenant\b|\btout de suite\b|\bsvp\b|s'il vous pla[iî]t|\burgent\b|\baujourd|\bquand\b|\bcomment\b|\bpourquoi\b|\boù\b|\bqui\b|\bcombien\b|\best-ce\b|\bpeux\b|\bpouvez\b|\bbesoin\b|\bveux\b|\bvouloir\b|\baide\b|\baidez\b|\bbonjour\b|\bbonsoir\b|\bsalut\b|\bappel\b|\bdirecteur\b|\brendez\b|\brdv\b|\bpri[eè]re\b/i.test(raw);
  return { understood, wantsImmediate, reply: understood && wantsImmediate, reason: "heuristique", source: "heuristic" };
}

function extractJsonBlock(txt = "") {
  const start = txt.indexOf("{");
  const end = txt.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(txt.slice(start, end + 1));
  } catch {
    return null;
  }
}

// Décide si l'assistant doit répondre quand le directeur a déjà traité la
// personne dans la journée. Il répond seulement s'il comprend clairement le
// message ET que la personne semble attendre une réponse rapide.
export async function decideAutoReply({ contactName, messages, lastUserText }) {
  const fallback = heuristicDecision(lastUserText);
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return fallback;

  const t = currentTimeContext();
  const system = `Tu es le filtre de décision d'un assistant WhatsApp professionnel d'un centre d'accueil.
Le directeur a déjà répondu personnellement à cette personne aujourd'hui. L'assistant doit donc rester discret pour ne pas gêner.
Il ne répond QUE si les deux conditions sont vraies :
1) il comprend clairement le dernier message ;
2) la personne attend visiblement une réponse rapide ou immédiate (question directe, besoin, urgence, demande d'information).
Si le message est incompréhensible, vide, ambigu, ou n'attend pas de réponse (simple remarque, "ok", "merci", "d'accord"), il ne répond pas.
Heure actuelle : ${t.timeStr}.
Réponds UNIQUEMENT par un objet JSON, sans texte autour :
{"understood": true/false, "wants_immediate": true/false, "reason": "courte raison"}`;

  const convo = (messages || []).slice(-10)
    .map((m) => `${m.role === "assistant" ? "Centre" : "Personne"}: ${m.content}`)
    .join("\n");

  const payload = {
    model: DEFAULT_MODEL,
    temperature: 0.1,
    max_tokens: 80,
    messages: [
      { role: "system", content: system },
      { role: "user", content: `Historique récent:\n${convo || "(vide)"}\n\nDernier message de la personne: ${lastUserText || "(vide)"}` },
    ],
  };

  try {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return fallback;
    const txt = data?.choices?.[0]?.message?.content || "";
    const json = extractJsonBlock(txt);
    if (!json || typeof json.understood !== "boolean") return fallback;
    const understood = !!json.understood;
    const wantsImmediate = !!json.wants_immediate;
    return {
      understood,
      wantsImmediate,
      reply: understood && wantsImmediate,
      reason: String(json.reason || "").slice(0, 200),
      source: "ai",
    };
  } catch {
    return fallback;
  }
}

function fallbackReply(contactName, contextNote, timeCtx) {
  const hello = timeCtx?.greeting || "Bonjour";
  const who = contactName ? ` ${contactName}` : "";
  if (contextNote && /appel manqué/i.test(contextNote)) {
    return `${hello}${who}, j'ai bien vu votre appel. Le directeur n'est pas disponible pour le moment, mais je suis là pour vous écouter. Si vous le souhaitez, laissez-moi un message.`;
  }
  return `${hello}${who}, je vous remercie pour votre message. Le directeur est momentanément occupé, mais je suis là pour vous écouter. Dites-moi ce qui vous amène, je prendrai le temps de vous lire avec attention.`;
}
