// WhatsApp Cloud API (officielle, Meta) — remplace la connexion par QR code (Baileys).
import crypto from "node:crypto";
import express from "express";
import { isMedia, mediaToText } from "./media.js";
import { addNote, removeNote, getNotes, getKV, setKV } from "./settings.js";
import {
  handleInboundMessage,
  handleDirectorOutboundMessage,
  normalizeWaId,
  setTypingImplementation,
  processDueReplies,
  silenceConversation,
  resumeConversation,
  silenceAll,
  resumeAll,
  activeStartHour,
  todayKey,
  addBlock,
  removeBlock,
  listBlocks,
  setPresence,
} from "./logic.js";

const GRAPH = `https://graph.facebook.com/${process.env.GRAPH_VERSION || "v21.0"}`;
const TOKEN = () => process.env.WHATSAPP_TOKEN || "";
const PHONE_ID = () => process.env.WHATSAPP_PHONE_NUMBER_ID || "";
const VERIFY_TOKEN = () => process.env.WHATSAPP_VERIFY_TOKEN || "";
const APP_SECRET = () => process.env.META_APP_SECRET || "";

let lastWebhookAt = null;
let lastSendError = null;

export function isWaReady() {
  return !!(TOKEN() && PHONE_ID());
}

export function getWaStatus() {
  return {
    status: isWaReady() ? "open" : "not_configured",
    phoneNumberId: PHONE_ID() || null,
    lastWebhookAt,
    lastSendError,
    me: PHONE_ID() ? { id: PHONE_ID() } : null,
  };
}

async function graph(path, body) {
  const res = await fetch(`${GRAPH}${path}`, {
    method: "POST",
    signal: AbortSignal.timeout(20000),
    headers: { Authorization: `Bearer ${TOKEN()}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || `HTTP ${res.status}`;
    lastSendError = { at: new Date().toISOString(), message: msg, code: data?.error?.code };
    throw new Error(`WhatsApp API: ${msg}`);
  }
  lastSendError = null;
  return data;
}

const selfSent = new Set();

export async function sendWaText(toWaId, text) {
  if (!isWaReady()) throw new Error("WhatsApp Cloud API non configuré (WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID)");
  const to = normalizeWaId(String(toWaId).split("@")[0]);
  const data = await graph(`/${PHONE_ID()}/messages`, {
    messaging_product: "whatsapp",
    to,
    type: "text",
    text: { body: String(text).slice(0, 4000), preview_url: false },
  });
  const id = data?.messages?.[0]?.id;
  if (id) {
    selfSent.add(id);
    setTimeout(() => selfSent.delete(id), 10 * 60 * 1000).unref?.();
  }
  return data;
}

// Marque le message comme lu et affiche « en train d'écrire… »
let lastInboundId = new Map();
setTypingImplementation(async (to) => {
  const id = lastInboundId.get(normalizeWaId(String(to).split("@")[0]));
  if (!id || !isWaReady()) return;
  await graph(`/${PHONE_ID()}/messages`, {
    messaging_product: "whatsapp",
    status: "read",
    message_id: id,
    typing_indicator: { type: "text" },
  }).catch(() => {});
});

async function downloadMedia(mediaId) {
  const meta = await fetch(`${GRAPH}/${mediaId}`, {
    signal: AbortSignal.timeout(20000),
    headers: { Authorization: `Bearer ${TOKEN()}` },
  }).then((r) => r.json());
  if (!meta?.url) throw new Error("média introuvable");
  const res = await fetch(meta.url, {
    signal: AbortSignal.timeout(40000),
    headers: { Authorization: `Bearer ${TOKEN()}` },
  });
  if (!res.ok) throw new Error(`téléchargement média ${res.status}`);
  return { buffer: Buffer.from(await res.arrayBuffer()), mime: meta.mime_type, size: meta.file_size };
}

const MEDIA_TYPES = { audio: "audioMessage", image: "imageMessage", video: "videoMessage" };

function extractText(msg) {
  switch (msg.type) {
    case "text": return msg.text?.body || "";
    case "button": return msg.button?.text || msg.button?.payload || "";
    case "interactive":
      return msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title || "";
    case "image": return msg.image?.caption || "";
    case "video": return msg.video?.caption || "";
    case "document": return msg.document?.caption || "[Document reçu]";
    case "sticker": return "[Sticker reçu]";
    case "location": return "[Localisation reçue]";
    case "contacts": return "[Contact reçu]";
    case "reaction": return "";
    default: return msg.type ? `[Message WhatsApp: ${msg.type}]` : "";
  }
}


// Numéro(s) autorisé(s) à mettre à jour l'IA (par défaut 64288441). Comparaison sur les 8 derniers chiffres.
function isUpdateNumber(number) {
  const list = (process.env.UPDATE_NUMBERS || "64288441").split(",").map(normalizeWaId).filter(Boolean);
  return list.some((n) => number === n || (n.length >= 8 && number.endsWith(n.slice(-8))));
}

const AI_PREFIX = /^\s*ai\s*[:：]\s*/i;


// « bloquer George », « bloquer 22967566800 », « ne pas répondre à George »
function blockTarget(body) {
  let m = body.match(/^bloquer\s+(.+)$/i);
  if (m) return m[1].trim();
  m = body.match(/^ne\s+(?:plus|pas)\s+r[ée]pondre\s+[àa]\s+(.+)$/i) || body.match(/^ne\s+r[ée]ponds?\s+plus\s+[àa]\s+(.+)$/i);
  if (!m) return null;
  const t = m[1].trim();
  // Évite de confondre avec une consigne (« ne pas répondre aux questions sur… »)
  const looksLikeNumber = /^[\d\s+()-]+$/.test(t);
  const looksLikeName = t.split(/\s+/).length <= 3 && !/^(le|la|les|l'|aux|au|des|un|une|ce|cette|ces|tout|toute|toutes|tous)\b/i.test(t);
  return looksLikeNumber || looksLikeName ? t : null;
}

// Retourne true si le message était une mise à jour (commençant par « Ai: »)
async function handleUpdateMessage(number, text) {
  if (!AI_PREFIX.test(text || "")) return false;
  const body = text.replace(AI_PREFIX, "").trim();
  let answer;
  if (!body) {
    answer = "Écrivez votre mise à jour après « Ai: ». Exemple : Ai: Le savon au karité coûte 2000 FCFA.";
  } else if (/^(absent|je suis absent)$/i.test(body)) {
    await setPresence("absent");
    answer = "🏃 Mode ABSENT : je réponds tout de suite à tout le monde. Pour arrêter : Ai: présent (je me tais) ou Ai: normal (attente de 5 min).";
  } else if (/^(pr[ée]sent|je suis pr[ée]sent)$/i.test(body)) {
    await setPresence("present");
    answer = "🔕 Mode PRÉSENT : je ne réponds plus à personne (urgences vitales exceptées). Pour me réactiver : Ai: absent ou Ai: normal.";
  } else if (/^normal$/i.test(body)) {
    await setPresence("normal");
    answer = "✅ Mode NORMAL : j'attends 5 min avant de répondre à un message seul, et je réponds tout de suite si la personne écrit deux fois de suite.";
  } else if (/^(liste\s+(blocage|bloqu[ée]s?)|bloqu[ée]s)$/i.test(body)) {
    const bl = await listBlocks();
    answer = bl.length ? "Je ne réponds pas à :\n" + bl.map((b) => `- ${b.label || b.name || ""}${b.number ? ` (+${b.number})` : ""}`).join("\n") : "Aucun numéro bloqué.";
  } else if (/^d[ée]bloquer\s+(.+)$/i.test(body)) {
    const n = await removeBlock(body.replace(/^d[ée]bloquer\s+/i, ""));
    answer = n ? `✅ Débloqué (${n}). Je réponds de nouveau.` : "Introuvable dans la liste. Écrivez « Ai: liste blocage ».";
  } else if (blockTarget(body)) {
    answer = await addBlock(blockTarget(body));
  } else if (/^liste$/i.test(body)) {
    const list = await getNotes();
    answer = list.length ? "Mises à jour actuelles :\n" + list.map((x, i) => `${i + 1}. ${x.text}`).join("\n") : "Aucune mise à jour enregistrée.";
  } else if (/^(supprimer|effacer|retirer)\s+(\d+)$/i.test(body)) {
    const gone = await removeNote(Number(body.match(/(\d+)$/)[1]));
    answer = gone ? `Supprimé : ${gone.text}` : "Numéro introuvable. Écrivez « Ai: liste » pour voir les numéros.";
  } else {
    const count = await addNote(body);
    answer = `✅ Noté (${count} mise(s) à jour au total). L'IA l'utilisera dès maintenant.\nPour voir : Ai: liste — pour retirer : Ai: supprimer 1`;
  }
  await sendWaText(number, answer);
  return true;
}

async function handleMessage(msg, profileName) {
  if (!msg?.from || msg.type === "reaction") return;
  // Groupes : jamais lus, jamais analysés, jamais de réponse
  if (msg.group_id || msg.context?.group_id) return;
  const number = normalizeWaId(msg.from);
  lastInboundId.set(number, msg.id);
  if (lastInboundId.size > 2000) lastInboundId.clear();

  let text = extractText(msg);
  const directors = (process.env.DIRECTOR_NUMBERS || "").split(",").map(normalizeWaId);

  const mType = MEDIA_TYPES[msg.type];
  if (mType && !directors.includes(number)) {
    const node = msg[msg.type] || {};
    text = await mediaToText({
      type: mType,
      node: { mimetype: node.mime_type },
      caption: node.caption || "",
      sender: number,
      download: async () => (await downloadMedia(node.id)).buffer,
    });
  } else if (mType) {
    text = text || `[${msg.type} reçu]`;
  }

  const isStaff = directors.includes(number) || isUpdateNumber(number);
  const cmd = String(text || "").trim();
  // « / » depuis le numéro du directeur : silence général jusqu'à demain ; « \\ » : reprise
  if (isStaff && (cmd === "/" || cmd === "\\")) {
    if (cmd === "/") {
      await silenceAll();
      await sendWaText(number, `🔕 Je ne réponds plus à personne jusqu'à demain ${activeStartHour()}h. Pour me réactiver aujourd'hui, envoyez \\`);
    } else {
      await resumeAll();
      await sendWaText(number, "🔔 Réactivé : je réponds de nouveau.");
    }
    return;
  }
  if (isUpdateNumber(number) && (await handleUpdateMessage(number, text))) return;

  // « / » ou « \\ » envoyé par un client : agit seulement sur sa conversation, sans aucune réponse
  if (!isStaff && (cmd === "/" || cmd === "\\")) {
    if (cmd === "/") await silenceConversation(number);
    else await resumeConversation(number);
    return;
  }

  await handleInboundMessage({
    from: number,
    jid: null,
    name: profileName || "",
    text,
    waMessageId: msg.id || null,
    messageType: mType || msg.type || "text",
    isMissedCall: false,
  });
}


async function notifyDirectors(text) {
  const directors = (process.env.DIRECTOR_NUMBERS || "").split(",").map(normalizeWaId).filter(Boolean);
  for (const d of directors) {
    try { await sendWaText(d, text); } catch (e) { console.error("notification directeur impossible", e?.message || e); }
  }
}

// Une seule fois par jour : explique au directeur comment faire taire / réactiver l'IA
async function maybeSendTip() {
  const today = todayKey();
  if ((await getKV("tip_day").catch(() => null)) === today) return;
  await setKV("tip_day", today);
  await notifyDirectors(
    `💡 Astuce (envoyée une fois par jour) : quand vous répondez vous-même, je me tais 30 min avec la personne. Pour que je reste silencieux jusqu'à demain ${activeStartHour()}h, écrivez / (valable pour tout le monde). Pour me réactiver le même jour, écrivez \\. Pour un seul numéro, écrivez au numéro de mise à jour : Ai: bloquer + le numéro ou le nom.`
  );
}

// Messages envoyés depuis l'application WhatsApp Business du Centre (mode coexistence)
async function handleEcho(e) {
  if (!e || e.group_id) return;
  if (e.id && selfSent.has(e.id)) return;
  const to = normalizeWaId(e.to || "");
  if (!to) return;
  const text = e.text?.body || (e.type && e.type !== "text" ? `[${e.type}]` : "");
  const cmd = text.trim();
  if (cmd === "/") {
    const until = await silenceAll();
    await notifyDirectors(`🔕 Je ne réponds plus à personne jusqu'à demain ${activeStartHour()}h. Pour me réactiver aujourd'hui, écrivez \\`);
    return;
  }
  if (cmd === "\\") {
    await resumeAll();
    await notifyDirectors("🔔 Réactivé : je réponds de nouveau.");
    return;
  }
  await handleDirectorOutboundMessage({ to, jid: null, text: text || "[Message du directeur]", waMessageId: e.id || null, messageType: e.type || "text" });
  await maybeSendTip();
}


// Appels WhatsApp (Calling API de Meta) : l'assistant ne décroche jamais, donc tout appel entrant est « manqué »
const callSeen = new Map();

async function handleCallEvent(call, names) {
  if (!call || call.group_id) return;
  if (String(call.direction || "").toUpperCase() !== "USER_INITIATED") return;
  const event = String(call.event || "").toLowerCase();
  const from = normalizeWaId(call.from || "");
  if (event === "connect") {
    if (call.id) {
      callSeen.set(call.id, from);
      setTimeout(() => callSeen.delete(call.id), 15 * 60 * 1000).unref?.();
    }
    return;
  }
  if (event !== "terminate") return;
  const number = from || callSeen.get(call.id) || "";
  callSeen.delete(call.id);
  if (!number) return; // numéro masqué par Meta (identifiant d'utilisateur) : impossible de répondre
  if (Number(call.duration || 0) > 0) return; // appel réellement décroché
  await handleInboundMessage({
    from: number,
    jid: null,
    name: names?.get(number) || "",
    text: "[Appel WhatsApp manqué]",
    waMessageId: call.id ? `call:${call.id}` : null,
    messageType: "call_missed",
    isMissedCall: true,
  });
}

export const webhookRouter = express.Router();

// Vérification du webhook par Meta (une seule fois, à l'enregistrement de l'URL)
webhookRouter.get("/webhook", (req, res) => {
  const ok = req.query["hub.mode"] === "subscribe" && VERIFY_TOKEN() && req.query["hub.verify_token"] === VERIFY_TOKEN();
  if (ok) return res.status(200).type("text/plain").send(String(req.query["hub.challenge"] || ""));
  res.sendStatus(403);
});

// Réception des messages
webhookRouter.post("/webhook", (req, res) => {
  const secret = APP_SECRET();
  if (secret) {
    const given = String(req.headers["x-hub-signature-256"] || "");
    const expected = "sha256=" + crypto.createHmac("sha256", secret).update(req.rawBody || Buffer.alloc(0)).digest("hex");
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(401);
  } else {
    console.warn("[webhook] META_APP_SECRET absent : signature non vérifiée");
  }

  res.sendStatus(200); // Meta exige une réponse rapide
  lastWebhookAt = new Date().toISOString();

  const entries = req.body?.entry || [];
  (async () => {
    for (const entry of entries) {
      for (const change of entry.changes || []) {
        const value = change.value || {};
        if (change.field === "smb_message_echoes") {
          for (const e of value.message_echoes || []) {
            try { await handleEcho(e); } catch (err) { console.error("echo handling error", err?.message || err); }
          }
          continue;
        }
        const names = new Map((value.contacts || []).map((c) => [c.wa_id, c.profile?.name || ""]));
        for (const call of value.calls || []) {
          try { await handleCallEvent(call, names); } catch (err) { console.error("call handling error", err?.message || err); }
        }
        for (const msg of value.messages || []) {
          try {
            await handleMessage(msg, names.get(msg.from));
          } catch (e) {
            console.error("message handling error", e?.message || e);
          }
        }
      }
    }
  })();
});

export async function startWhatsApp() {
  if (!isWaReady()) {
    console.warn("[WhatsApp] Cloud API non configurée : définissez WHATSAPP_TOKEN et WHATSAPP_PHONE_NUMBER_ID");
    return;
  }
  console.log("[WhatsApp] Cloud API prête. Numéro ID:", PHONE_ID());
  setTimeout(() => processDueReplies({ limit: 20 }).catch(() => {}), 2000);
}

export async function shutdownWhatsApp() {}
