import * as ns from "@whiskeysockets/baileys";
import Pino from "pino";
import QRCode from "qrcode";
import { isMedia, mediaToText } from "./media.js";
import { randomBytes } from "node:crypto";
import { usePostgresAuthState, clearAuthState } from "./auth-store.js";
import { handleInboundMessage, handleDirectorOutboundMessage, processDueReplies } from "./logic.js";
import { normalizeWaId, setTypingImplementation } from "./logic.js";

// Compatible avec les deux formats de Baileys (CommonJS et ESM)
const baileys = { ...ns.default, ...ns };
const makeWASocket = typeof ns.default === "function" ? ns.default : ns.default.default;
const { DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore } = baileys;

const logger = Pino({ level: process.env.LOG_LEVEL || "warn" });
let sock = null;
let currentQr = null;
let currentPairingCode = null;
let connectionStatus = "starting";
let lastDisconnectReason = null;
let starting = false;
let reconnectAttempts = 0;
let reconnectTimer = null;
let connectedSince = null;

function nextReconnectDelay() {
  const base = Math.min(30000, 1000 * 2 ** Math.min(reconnectAttempts, 5));
  const jitter = Math.floor(Math.random() * 1000);
  return Math.min(60000, base + jitter);
}

export function getWaStatus() {
  return {
    status: connectionStatus,
    hasQr: !!currentQr,
    hasPairingCode: !!currentPairingCode,
    pairingCode: currentPairingCode,
    lastDisconnectReason,
    reconnectAttempts,
    connectedSince,
    uptimeSeconds: connectedSince ? Math.round((Date.now() - connectedSince) / 1000) : 0,
    me: sock?.user || null,
  };
}

export function getCurrentQr() {
  return currentQr;
}

export async function getQrDataUrl() {
  if (!currentQr) return null;
  return QRCode.toDataURL(currentQr, { margin: 1, width: 320 });
}

function jidToNumber(jid = "") {
  return normalizeWaId(String(jid).split("@")[0].split(":")[0]);
}

// Uniquement les discussions privées (pas de groupes, statuts, chaînes)
function isPrivateJid(jid = "") {
  return /@(s\.whatsapp\.net|lid)$/.test(String(jid));
}

function cleanJid(jid = "") {
  const [user, server] = String(jid).split("@");
  return server ? `${user.split(":")[0]}@${server}` : "";
}

function unwrap(m) {
  return m?.ephemeralMessage?.message || m?.viewOnceMessage?.message || m?.viewOnceMessageV2?.message ||
    m?.documentWithCaptionMessage?.message || m;
}

const IGNORED_TYPES = ["protocolMessage", "reactionMessage", "senderKeyDistributionMessage", "messageContextInfo"];

function extractTextFromMessage(message = {}) {
  const m = message;
  if (!m) return "";
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.imageMessage?.caption) return m.imageMessage.caption || "[Image reçue]";
  if (m.videoMessage?.caption) return m.videoMessage.caption || "[Vidéo reçue]";
  if (m.documentMessage?.caption) return m.documentMessage.caption || "[Document reçu]";
  if (m.buttonsResponseMessage?.selectedButtonId) return m.buttonsResponseMessage.selectedButtonId;
  if (m.buttonsResponseMessage?.selectedDisplayText) return m.buttonsResponseMessage.selectedDisplayText;
  if (m.listResponseMessage?.singleSelectReply?.selectedRowId) return m.listResponseMessage.singleSelectReply.selectedRowId;
  if (m.listResponseMessage?.title) return m.listResponseMessage.title;
  if (m.templateButtonReplyMessage?.selectedId) return m.templateButtonReplyMessage.selectedId;
  if (m.reactionMessage?.text) return m.reactionMessage.text;
  if (m.audioMessage) return "[Message vocal reçu]";
  if (m.stickerMessage) return "[Sticker reçu]";
  if (m.contactMessage) return "[Contact reçu]";
  if (m.contactsArrayMessage) return "[Contacts reçus]";
  if (m.locationMessage) return "[Localisation reçue]";
  const keys = Object.keys(m || {});
  return keys.length ? `[Message WhatsApp: ${keys[0]}]` : "";
}

const selfSentIds = new Set();

function rememberSelfSent(id) {
  if (!id) return;
  selfSentIds.add(id);
  const t = setTimeout(() => selfSentIds.delete(id), 10 * 60 * 1000);
  if (t.unref) t.unref();
}

export function isWaReady() {
  return !!sock && connectionStatus === "open";
}

export async function sendWaText(toWaId, text) {
  if (!sock) throw new Error("WhatsApp non connecté");
  const jid = String(toWaId).includes("@") ? String(toWaId) : `${normalizeWaId(toWaId)}@s.whatsapp.net`;
  // Identifiant mémorisé AVANT l'envoi : la réponse du bot n'est jamais prise pour celle du directeur
  const messageId = "3EB0" + randomBytes(9).toString("hex").toUpperCase();
  rememberSelfSent(messageId);
  const result = await sock.sendMessage(jid, { text }, { messageId });
  rememberSelfSent(result?.key?.id);
  return result;
}

setTypingImplementation(async (to) => {
  if (!sock) return;
  const jid = String(to).includes("@") ? String(to) : `${normalizeWaId(to)}@s.whatsapp.net`;
  await sock.sendPresenceUpdate("composing", jid);
});

const acceptedCalls = new Set();

async function handleCallEvents(calls = []) {
  for (const call of calls) {
    const status = String(call.status || "").toLowerCase();
    if (status === "accept") acceptedCalls.add(call.id);
    // Appel terminé sans avoir été décroché (le doublon est ignoré grâce à l'identifiant)
    const isMissed = ["timeout", "reject", "missed", "terminate"].includes(status) && !acceptedCalls.has(call.id);
    if (!isMissed) continue;
    const jid = cleanJid(call.from || call.chatId || "");
    if (!isPrivateJid(jid) || call.isGroup) continue;
    const from = jidToNumber(jid);
    await handleInboundMessage({
      from,
      jid,
      name: "",
      text: "[Appel WhatsApp manqué]",
      waMessageId: call.id ? `call:${call.id}` : null,
      messageType: "call_missed",
      isMissedCall: true,
    });
  }
}

export async function requestPairingCode(phoneNumber) {
  if (!sock) throw new Error("WhatsApp pas prêt. Réessaie dans quelques secondes.");
  const num = normalizeWaId(phoneNumber);
  if (!num) throw new Error("Numéro invalide");
  const code = await sock.requestPairingCode(num);
  currentPairingCode = code;
  currentQr = null;
  connectionStatus = "pairing_code_ready";
  return code;
}

export async function startWhatsApp() {
  if (starting || (sock && connectionStatus !== "closed")) return sock;
  starting = true;
  try {
    const { state, saveCreds } = await usePostgresAuthState();
    const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

    const s = makeWASocket({
      version,
      logger,
      printQRInTerminal: false,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      generateHighQualityLinkPreview: false,
      markOnlineOnConnect: false,
      // Groupes, statuts, diffusions et chaînes : ignorés dès la réception (aucun décryptage, aucune analyse)
      shouldIgnoreJid: (jid) => {
        const j = String(jid || "");
        return j.endsWith("@g.us") || j.endsWith("@broadcast") || j.endsWith("@newsletter");
      },
      syncFullHistory: false,
      browser: ["SagesseDeDieu", "Chrome", "1.0.0"],
    });
    sock = s;
    connectionStatus = "connecting";

    s.ev.on("creds.update", () => {
      if (s !== sock) return;
      saveCreds().catch((e) => console.error("saveCreds error", e?.message || e));
    });

    s.ev.on("connection.update", async (update) => {
      if (s !== sock) return; // ancienne session : on ignore
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        currentQr = qr;
        currentPairingCode = null;
        connectionStatus = "qr_ready";
        console.log("[WhatsApp] QR prêt. Ouvre /qr pour le scanner.");
      }
      if (connection === "open") {
        currentQr = null;
        currentPairingCode = null;
        connectionStatus = "open";
        lastDisconnectReason = null;
        reconnectAttempts = 0;
        connectedSince = Date.now();
        console.log("[WhatsApp] Connecté:", sock.user?.id || "");
        setTimeout(() => processDueReplies({ limit: 20 }).catch(() => {}), 2000);
      }
      if (connection === "close") {
        const code = lastDisconnect?.error?.output?.statusCode;
        lastDisconnectReason = code;
        const loggedOut = code === DisconnectReason.loggedOut;
        console.warn("[WhatsApp] Déconnecté. code=", code, "loggedOut=", loggedOut);
        connectionStatus = "closed";
        currentQr = null;
        currentPairingCode = null;
        connectedSince = null;
        sock = null;
        if (loggedOut) {
          reconnectAttempts = 0;
          try { await clearAuthState(); } catch {}
        } else {
          reconnectAttempts += 1;
        }
        const delay = loggedOut ? 2000 : nextReconnectDelay();
        console.log(`[WhatsApp] Reconnexion dans ${Math.round(delay / 1000)}s (tentative ${reconnectAttempts})`);
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          startWhatsApp().catch((e) => console.error("WA reconnect failed", e?.message || e));
        }, delay);
      }
    });

    s.ev.on("messages.upsert", async ({ messages }) => {
      if (!messages) return;
      for (const msg of messages) {
        try {
          if (!msg?.message) continue;
          const remoteJid = cleanJid(msg.key?.remoteJid || "");
          if (!isPrivateJid(remoteJid)) continue;

          // Vieux messages resynchronisés : ignorés
          const ts = msg.messageTimestamp?.toNumber?.() ?? Number(msg.messageTimestamp || 0);
          if (ts && Date.now() / 1000 - ts > 3600) continue;

          const content = unwrap(msg.message);
          const messageType = Object.keys(content).find((key) => !IGNORED_TYPES.includes(key));
          if (!messageType) continue;

          const fromMe = !!msg.key?.fromMe;
          // Numéro réel : on préfère le vrai numéro (@s.whatsapp.net) à l'identifiant @lid
          const pnRaw = fromMe
            ? (msg.key?.remoteJidAlt || "")
            : (msg.key?.senderPn || msg.key?.remoteJidAlt || "");
          const pn = /@s\.whatsapp\.net$/.test(String(pnRaw)) ? pnRaw : "";
          const number = jidToNumber(pn || remoteJid);
          const text = extractTextFromMessage(content);
          const waMessageId = msg.key?.id || null;
          console.log(`[msg] ${fromMe ? "sortant" : "reçu"} de ${number} type=${messageType}`);

          if (fromMe) {
            // Les envois du bot ne comptent pas comme "directeur"
            if (waMessageId && selfSentIds.has(waMessageId)) continue;
            await handleDirectorOutboundMessage({
              to: number,
              jid: remoteJid,
              text: text || "[Message du directeur]",
              waMessageId,
              messageType,
            });
          } else {
            let inboundText = text;
            const directors = (process.env.DIRECTOR_NUMBERS || "").split(",").map(normalizeWaId);
            if (isMedia(messageType) && !directors.includes(number)) {
              s.sendPresenceUpdate("composing", remoteJid).catch(() => {});
              inboundText = await mediaToText({
                type: messageType,
                node: content[messageType],
                caption: content[messageType]?.caption || "",
                sender: number,
                download: () => baileys.downloadMediaMessage(
                  { ...msg, message: content }, "buffer", {}, { logger, reuploadRequest: s.updateMediaMessage }
                ),
              });
            }
            await handleInboundMessage({
              from: number,
              jid: remoteJid,
              name: msg.pushName || "",
              text: inboundText,
              waMessageId,
              messageType,
              isMissedCall: false,
            });
          }
        } catch (e) {
          console.error("message handling error", e?.message || e);
        }
      }
    });

    s.ev.on("call", async (calls) => {
      try { await handleCallEvents(calls || []); } catch (e) { console.error("call handling error", e?.message || e); }
    });

    return sock;
  } finally {
    starting = false;
  }
}

export async function logoutWhatsApp() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  starting = false;
  connectionStatus = "logging_out";
  const old = sock;
  sock = null; // les événements de cette session seront ignorés
  console.log("[WhatsApp] Déconnexion demandée (logout + effacement de la session)...");
  try {
    if (old) await old.logout();
  } catch (e) {
    console.warn("[WhatsApp] logout error", e?.message || e);
  }
  try {
    old?.end(undefined);
  } catch {}
  currentQr = null;
  currentPairingCode = null;
  connectedSince = null;
  reconnectAttempts = 0;
  try {
    await clearAuthState();
  } catch (e) {
    console.warn("[WhatsApp] clearAuth error", e?.message || e);
  }
  connectionStatus = "closed";
  console.log("[WhatsApp] Session déconnectée. Un nouveau QR sera généré.");
  setTimeout(() => {
    startWhatsApp().catch((e) => {
      starting = false;
      console.error("WA restart after logout failed", e?.message || e);
    });
  }, 1500);
  return getWaStatus();
}

export async function reconnectWhatsApp() {
  await shutdownWhatsApp();
  try {
    await startWhatsApp();
  } catch (e) {
    console.error("WA reconnect error", e?.message || e);
  }
  return getWaStatus();
}

export async function shutdownWhatsApp() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  starting = false;
  connectionStatus = "closed";
  connectedSince = null;
  const old = sock;
  sock = null;
  try { old?.end(undefined); } catch {}
}
