import * as ns from "@whiskeysockets/baileys";
import Pino from "pino";
import QRCode from "qrcode";
import { usePostgresAuthState, clearAuthState } from "./auth-store.js";
import { handleInboundMessage, handleDirectorOutboundMessage, processDueReplies } from "./logic.js";
import { normalizeWaId } from "./logic.js";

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
let suppressReconnect = false;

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
  const raw = String(jid).split("@")[0].split(":")[0];
  return normalizeWaId(raw);
}

function isGroupJid(jid = "") {
  return String(jid).endsWith("@g.us");
}

function isStatusJid(jid = "") {
  return String(jid) === "status@broadcast";
}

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

export async function sendWaText(toWaId, text) {
  if (!sock) throw new Error("WhatsApp non connecté");
  const jid = `${normalizeWaId(toWaId)}@s.whatsapp.net`;
  const result = await sock.sendMessage(jid, { text });
  rememberSelfSent(result?.key?.id);
  return result;
}

async function handleCallEvents(calls = []) {
  for (const call of calls) {
    const status = String(call.status || "").toLowerCase();
    const isMissed = ["timeout", "reject", "missed"].includes(status);
    if (!isMissed) continue;
    const from = jidToNumber(call.from || call.chatId || "");
    if (!from) continue;
    await handleInboundMessage({
      from,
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
  if (starting) return sock;
  starting = true;
  try {
    const { state, saveCreds } = await usePostgresAuthState();
    const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

    sock = makeWASocket({
      version,
      logger,
      printQRInTerminal: false,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      generateHighQualityLinkPreview: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      browser: ["SagesseDeDieu", "Chrome", "1.0.0"],
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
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
        starting = false;
        if (suppressReconnect) {
          suppressReconnect = false;
          return;
        }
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
          startWhatsApp().catch((e) => { starting = false; console.error("WA reconnect failed", e?.message || e); });
        }, delay);
      }
    });

    sock.ev.on("messages.upsert", async ({ messages }) => {
      if (!messages) return;
      for (const msg of messages) {
        try {
          if (!msg?.message) continue;
          if (isStatusJid(msg.key?.remoteJid || "")) continue;
          const remoteJid = msg.key?.remoteJid || "";
          if (isGroupJid(remoteJid)) continue;

          const fromMe = !!msg.key?.fromMe;
          const remoteNumber = jidToNumber(msg.key?.remoteJidAlt || remoteJid);
          const participantNumber = jidToNumber(msg.key?.participant || "");
          const number = fromMe ? remoteNumber : (participantNumber || remoteNumber);
          if (!number) continue;
          const text = extractTextFromMessage(msg.message);
          const waMessageId = msg.key?.id || null;
          const name = msg.pushName || "";

          if (fromMe) {
            // Ignore les messages que le bot vient d'envoyer lui-même (déjà
            // enregistrés comme réponses de l'assistant). Seuls les messages
            // réellement écrits par le propriétaire comptent comme "directeur".
            if (waMessageId && selfSentIds.has(waMessageId)) {
              selfSentIds.delete(waMessageId);
              continue;
            }
            await handleDirectorOutboundMessage({
              to: number,
              text: text || "[Message du directeur]",
              waMessageId,
              messageType: Object.keys(msg.message || {})[0] || "text",
            });
          } else {
            await handleInboundMessage({
              from: number,
              name,
              text,
              waMessageId,
              messageType: Object.keys(msg.message || {})[0] || "text",
              isMissedCall: false,
            });
          }
        } catch (e) {
          console.error("message handling error", e?.message || e);
        }
      }
    });

    sock.ev.on("call", async (calls) => {
      try { await handleCallEvents(calls || []); } catch (e) { console.error("call handling error", e?.message || e); }
    });

    return sock;
  } finally {
    // keep starting true while connected/connecting; reset on close handler
    if (connectionStatus === "closed") starting = false;
  }
}

export async function logoutWhatsApp() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  suppressReconnect = true;
  starting = false;
  connectionStatus = "logging_out";
  console.log("[WhatsApp] Déconnexion demandée (logout + effacement de la session)...");
  try {
    if (sock) await sock.logout();
  } catch (e) {
    console.warn("[WhatsApp] logout error", e?.message || e);
  }
  try {
    if (sock) sock.end(undefined);
  } catch {}
  sock = null;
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
  if (sock) {
    try { sock.end(undefined); } catch {}
    sock = null;
  }
}
