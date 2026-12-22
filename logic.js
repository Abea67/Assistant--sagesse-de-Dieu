import { query, withClient } from "./db.js";
import { getKV, setKV, delKV } from "./settings.js";
import { generateReply, decideAutoReply, greetingNow } from "./ai.js";

const REPLY_DELAY_MS = Math.max(5000, Number(process.env.REPLY_DELAY_MS || 300000));
const INACTIVITY_RESUME_MS = Math.max(60000, Number(process.env.DIRECTOR_INACTIVITY_RESUME_MS || 30 * 60 * 1000));
const TIMEZONE = process.env.TIMEZONE || process.env.TZ_NAME || "Africa/Porto-Novo";

// Heures de travail de l'assistant (heure locale du Centre) : ACTIVE_HOURS="7-24" (de 7h à minuit)
const [ACTIVE_START, ACTIVE_END] = (process.env.ACTIVE_HOURS || "7-24")
  .split("-").map((n) => Number(n.trim()));

function isActiveNow() {
  if (!Number.isFinite(ACTIVE_START) || !Number.isFinite(ACTIVE_END)) return true;
  let hour;
  try {
    hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: TIMEZONE, hour: "2-digit", hourCycle: "h23" }).format(new Date()));
  } catch {
    return true;
  }
  return ACTIVE_START <= ACTIVE_END
    ? hour >= ACTIVE_START && hour < ACTIVE_END
    : hour >= ACTIVE_START || hour < ACTIVE_END;
}

function localDateKey(d) {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit",
    }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}


// ---------- Commandes « / » (silence jusqu'à demain 7h) et « \\ » (reprise) ----------
export function todayKey() {
  return localDateKey(new Date());
}

export function activeStartHour() {
  return Number.isFinite(ACTIVE_START) ? ACTIVE_START : 7;
}

// Prochain moment où l'heure locale du Centre est « ACTIVE_START h 00 »
export function nextActiveStartDate() {
  const h = activeStartHour();
  const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: TIMEZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const base = Date.now() - (Date.now() % 60000);
  for (let i = 1; i <= 26 * 60; i++) {
    const t = base + i * 60000;
    const [hh, mm] = fmt.format(new Date(t)).split(":").map(Number);
    if (hh === h && mm === 0) return new Date(t);
  }
  return new Date(Date.now() + 12 * 3600 * 1000);
}

async function isSilenced(waId) {
  for (const key of [`silenced:${waId}`, "silenced:ALL"]) {
    const until = await getKV(key).catch(() => null);
    if (until && new Date(until).getTime() > Date.now()) return true;
  }
  return false;
}

export async function silenceConversation(waId) {
  const until = nextActiveStartDate();
  await setKV(`silenced:${waId}`, until.toISOString());
  await withClient(async (client) => { await clearPendingReply(client, waId); });
  return until;
}

export async function resumeConversation(waId) {
  await delKV(`silenced:${waId}`);
  await withClient(async (client) => {
    await client.query(`UPDATE conversations SET status='open', updated_at=NOW() WHERE wa_id=$1`, [waId]);
  });
}

export async function silenceAll() {
  const until = nextActiveStartDate();
  await setKV("silenced:ALL", until.toISOString());
  await query(`DELETE FROM pending_replies WHERE reason <> 'emergency'`);
  return until;
}

export async function setPresence(mode) {
  if (mode === "present" || mode === "absent") await setKV("presence", mode);
  else await delKV("presence");
  if (mode === "present") await query(`DELETE FROM pending_replies WHERE reason <> 'emergency'`);
}

export async function getPresence() {
  return (await getKV("presence").catch(() => null)) || "normal";
}

export async function resumeAll() {
  await delKV("silenced:ALL");
}

// ---------- Numéros ou noms à qui l'IA ne répond plus (géré par « Ai: bloquer ... ») ----------
async function readBlocks() {
  try { return JSON.parse((await getKV("blocked_list")) || "[]"); } catch { return []; }
}

const sameNumber = (a, b) => a && b && (a === b || (a.length >= 8 && b.length >= 8 && a.slice(-8) === b.slice(-8)));

export async function isBlocked(waId, name = "") {
  const list = await readBlocks();
  const lname = String(name || "").trim().toLowerCase();
  return list.some((b) => (b.number && sameNumber(waId, b.number)) || (b.name && lname && lname.includes(b.name.toLowerCase())));
}

export async function listBlocks() {
  return readBlocks();
}

export async function addBlock(target) {
  const raw = String(target || "").trim();
  const list = await readBlocks();
  const isNumber = /^[\d\s+()-]+$/.test(raw) && normalizeWaId(raw).length >= 8;
  if (isNumber) {
    const number = normalizeWaId(raw);
    if (!list.some((b) => sameNumber(number, b.number))) list.push({ number, label: raw });
    await setKV("blocked_list", JSON.stringify(list));
    await withClient(async (client) => { await clearPendingReply(client, number); });
    return `🚫 Je ne réponds plus au +${number}.`;
  }
  const found = await query(`SELECT wa_id, name FROM contacts WHERE lower(name) LIKE $1 LIMIT 6`, [`%${raw.toLowerCase()}%`]);
  const rows = found.rows || [];
  if (rows.length === 1) {
    const number = rows[0].wa_id;
    if (!list.some((b) => sameNumber(number, b.number))) list.push({ number, label: rows[0].name || raw });
    await setKV("blocked_list", JSON.stringify(list));
    await withClient(async (client) => { await clearPendingReply(client, number); });
    return `🚫 Je ne réponds plus à ${rows[0].name} (+${number}).`;
  }
  if (rows.length > 1) {
    return `Plusieurs contacts s'appellent comme ça :\n${rows.map((r) => `- ${r.name} : +${r.wa_id}`).join("\n")}\nEnvoyez : Ai: bloquer + le numéro choisi.`;
  }
  list.push({ name: raw });
  await setKV("blocked_list", JSON.stringify(list));
  return `🚫 Je ne répondrai plus à quiconque s'appelle « ${raw} » sur WhatsApp. Aucun contact de ce nom n'a encore écrit ; pour être précis, utilisez le numéro.`;
}

export async function removeBlock(target) {
  const raw = String(target || "").trim();
  const list = await readBlocks();
  const num = normalizeWaId(raw);
  const keep = list.filter((b) => {
    if (b.number && num.length >= 8 && sameNumber(num, b.number)) return false;
    const label = String(b.name || b.label || "").toLowerCase();
    if (label && raw && label.includes(raw.toLowerCase())) return false;
    return true;
  });
  if (keep.length === list.length) return null;
  await setKV("blocked_list", JSON.stringify(keep));
  return list.length - keep.length;
}

function sameLocalDay(a, b) {
  return localDateKey(a) === localDateKey(b);
}

let isReady = () => true;
let showTyping = async () => {};

// Affiche « en train d'écrire… » pendant la préparation de la réponse
export function setTypingImplementation(fn) {
  showTyping = fn;
}

export function setReadyCheck(fn) {
  isReady = fn;
}

// Détection volontairement large : mieux vaut un message de sécurité en trop.
const EMERGENCY_RE = /suicid|me tuer|me donner la mort|envie de mourir|veux mourir|en finir avec (la|ma) vie|mettre fin à (mes jours|ma vie)|ne (veux|peux) plus vivre|(ne )?respire (plus|pas)|du mal à respirer|inconscient|évanoui|convulsion|h[ée]morragie|saigne beaucoup|crise cardiaque|empoisonn|overdose|va me tuer|veut me tuer/i;

export function isEmergency(text = "") {
  return EMERGENCY_RE.test(String(text).replace(/[’]/g, "'"));
}

const EMERGENCY_REPLY = "Je suis un assistant automatique et ce que vous décrivez est urgent. Appelez tout de suite le SAMU au 112 ou les pompiers au 118 (Bénin), ou rendez-vous aux urgences les plus proches. Ne restez pas seul(e) : prévenez maintenant une personne près de vous. Je signale aussi votre message au directeur.";

let sendTextImpl = async () => { throw new Error("sendTextImpl non configuré"); };

export function setSendTextImplementation(fn) {
  sendTextImpl = fn;
}

export function normalizeWaId(value = "") {
  return String(value).replace(/[^\d]/g, "");
}

function sanitizeText(s = "") {
  return String(s).replace(/\s+/g, " ").trim().slice(0, 4000);
}

function isDirectorNumber(waId) {
  const directors = (process.env.DIRECTOR_NUMBERS || "")
    .split(",")
    .map((s) => normalizeWaId(s))
    .filter(Boolean);
  return directors.includes(normalizeWaId(waId));
}

// Retrouve le même contact qu'il arrive par son numéro ou par son identifiant @lid
async function resolveWaId(client, from, jid) {
  if (jid) {
    const r = await client.query(`SELECT wa_id FROM contacts WHERE jid=$1 LIMIT 1`, [jid]);
    if (r.rows[0]) return r.rows[0].wa_id;
  }
  return normalizeWaId(from);
}

async function ensureContact(client, waId, name, isDirector = false, jid = null) {
  const safeName = sanitizeText(name) || null;
  await client.query(
    `INSERT INTO contacts (wa_id, name, is_director, created_at, updated_at)
     VALUES ($1, $2, $3, NOW(), NOW())
     ON CONFLICT (wa_id) DO UPDATE
     SET name = COALESCE(EXCLUDED.name, contacts.name),
         is_director = contacts.is_director OR EXCLUDED.is_director,
         updated_at = NOW()`,
    [waId, safeName, isDirector]
  );
  if (jid) await client.query(`UPDATE contacts SET jid=$2 WHERE wa_id=$1`, [waId, jid]);
  await client.query(
    `INSERT INTO conversations (wa_id, status, updated_at)
     VALUES ($1, 'open', NOW())
     ON CONFLICT (wa_id) DO NOTHING`,
    [waId]
  );
}

async function getConversation(client, waId) {
  const r = await client.query(`SELECT * FROM conversations WHERE wa_id = $1 FOR UPDATE`, [waId]);
  return r.rows[0] || null;
}

async function getLastMessage(client, waId) {
  const r = await client.query(
    `SELECT role, direction, created_at FROM messages WHERE wa_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
    [waId]
  );
  return r.rows[0] || null;
}

async function recordMessage(client, { waId, direction, role, content, waMessageId = null, messageType = "text" }) {
  const text = sanitizeText(content);
  if (!text) return false;
  if (waMessageId) {
    const dup = await client.query(`SELECT 1 FROM messages WHERE wa_message_id = $1`, [waMessageId]);
    if (dup.rowCount > 0) return false;
  }
  await client.query(
    `INSERT INTO messages (wa_id, direction, role, content, wa_message_id, message_type)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [waId, direction, role, text, waMessageId, messageType]
  );
  return true;
}

let nextDueAt = 0; // 0 = vérifier au démarrage
let lastScan = 0;
const SAFETY_SCAN_MS = 60 * 60 * 1000;

async function setPendingReply(client, waId, reason, dueAtIso) {
  nextDueAt = Math.min(nextDueAt, new Date(dueAtIso).getTime());
  await client.query(
    `INSERT INTO pending_replies (wa_id, due_at, reason)
     VALUES ($1, $2, $3)
     ON CONFLICT (wa_id) DO UPDATE SET due_at = EXCLUDED.due_at, reason = EXCLUDED.reason, created_at = NOW()`,
    [waId, dueAtIso, reason]
  );
  await client.query(`UPDATE conversations SET pending_due_at = $2, pending_reason = $3, updated_at = NOW() WHERE wa_id = $1`, [waId, dueAtIso, reason]);
}

async function clearPendingReply(client, waId) {
  await client.query(`DELETE FROM pending_replies WHERE wa_id = $1`, [waId]);
  await client.query(`UPDATE conversations SET pending_due_at = NULL, pending_reason = NULL, updated_at = NOW() WHERE wa_id = $1`, [waId]);
}

async function pauseForDirector(client, waId, reason = "director_replied") {
  await clearPendingReply(client, waId);
  await client.query(
    `UPDATE conversations SET status = 'ai_paused_for_director', last_director_message_at = NOW(), updated_at = NOW() WHERE wa_id = $1`,
    [waId]
  );
  await client.query(
    `INSERT INTO handoffs (wa_id, reason, status) VALUES ($1, $2, 'open')`,
    [waId, reason]
  );
}

async function maybeResumeConversation(client, waId) {
  const r = await client.query(`SELECT status, last_director_message_at FROM conversations WHERE wa_id = $1`, [waId]);
  const conv = r.rows[0];
  if (!conv) return false;
  if (conv.status !== "ai_paused_for_director") return true;
  const lastDir = conv.last_director_message_at ? new Date(conv.last_director_message_at).getTime() : 0;
  if (lastDir && Date.now() - lastDir > INACTIVITY_RESUME_MS) {
    await client.query(`UPDATE conversations SET status='open', updated_at=NOW() WHERE wa_id=$1`, [waId]);
    await client.query(`UPDATE handoffs SET status='resumed', resolved_at=NOW() WHERE wa_id=$1 AND status='open'`, [waId]);
    return true;
  }
  return false;
}

async function getHistory(client, waId, limit = 16) {
  const r = await client.query(
    `SELECT role, content FROM messages WHERE wa_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
    [waId, limit]
  );
  return r.rows.reverse().map((m) => ({
    role: m.role === "assistant" || m.role === "director" ? "assistant" : "user",
    content: m.content,
  }));
}

async function latestDirectorMessageAt(client, waId) {
  const r = await client.query(
    `SELECT created_at FROM messages WHERE wa_id=$1 AND role='director' ORDER BY created_at DESC, id DESC LIMIT 1`,
    [waId]
  );
  return r.rows[0]?.created_at || null;
}

// Nombre de réponses de l'assistant depuis 00h (heure locale)
async function repliesToday(client, waId) {
  const r = await client.query(
    `SELECT created_at FROM messages WHERE wa_id=$1 AND role='assistant' ORDER BY created_at DESC, id DESC LIMIT 200`,
    [waId]
  );
  return r.rows.filter((m) => sameLocalDay(new Date(m.created_at), new Date())).length;
}

function introMessage(name, missedCall) {
  const who = name ? ` ${name}` : "";
  const call = missedCall ? " J'ai vu votre appel." : "";
  return `${greetingNow()}${who}, je suis l'assistant automatique du directeur de Guérison la Sagesse de Dieu.${call} Le directeur est en consultation. Vous pouvez laisser vos messages pour lui, il les prendra en charge dès son retour. Si vous avez des questions, je serai ravi d'y répondre (vous avez droit à ${maxReplies()} réponses par jour). Je suis à votre écoute : que désirez-vous ?\n\nSi vous ne souhaitez plus de réponses automatiques aujourd'hui, écrivez / (je me tais jusqu'à demain). Pour me réactiver, écrivez \\`;
}

const maxReplies = () => Number(process.env.MAX_REPLIES_PER_DAY) || 20;

const FAREWELL = "C'était ma dernière réponse pour aujourd'hui. Je suis ravi d'avoir discuté avec vous. Vous pouvez encore laisser vos messages, le directeur les prendra en charge dès son retour. À demain pour la prochaine discussion ! Merci d'avoir contacté Guérison la Sagesse de Dieu.";

const ONLY_GREETING = /^\s*(bonjour|bonsoir|salut|allo|all[ôo]|coucou|hello|hi|bjr|bsr|slt)?[\s!.,?]*(monsieur|madame|docteur|pasteur)?[\s!.,?]*$/i;

const CONVERSATION_DELAY_MS = 800;

async function directorRepliedToday(client, waId) {
  const at = await latestDirectorMessageAt(client, waId);
  if (!at) return false;
  return sameLocalDay(new Date(at), new Date());
}

async function resetPausedForNewDay(client, waId, conv) {
  if (conv?.status !== "ai_paused_for_director") return;
  await client.query(`UPDATE conversations SET status='open', updated_at=NOW() WHERE wa_id=$1`, [waId]);
  await client.query(`UPDATE handoffs SET status='resumed', resolved_at=NOW() WHERE wa_id=$1 AND status='open'`, [waId]);
}

function detectContextNote(text, { missedCall = false, askedDirector = false, angry = false } = {}) {
  const notes = [];
  if (missedCall) notes.push("L'utilisateur vient de faire un appel manqué. Répondre immédiatement avec bienveillance.");
  if (askedDirector) notes.push("L'utilisateur demande le directeur ou veut laisser un message. Proposer de transmettre au directeur.");
  if (angry) notes.push("L'utilisateur semble mécontent/agressif. Rester très calme, respectueux, désamorcer.");
  if (/douleur|malade|maladie|souffr|sang|fievre|fièvre|cancer|tumeur|diab|tension|migraine|handicap|infertil|enceinte|accident|crise|mental|depress/i.test(text)) {
    notes.push("La personne parle de santé/souffrance: compassion, écoute, pas de conseil médical/traitement/guérison, pas de promesse.");
  }
  return notes.join(" ");
}

function looksAngry(text = "") {
  return /nul|arnaq|escro|voleur|colere|colère|enerve|énervé|fou|idiot|stupide|merde|putain|jamais|toujours pas|mensonge|honte/i.test(text);
}

function asksDirector(text = "") {
  return /directeur|responsable|pasteur|parler au patron|laisser un message|rappeler|le joindre|contacter le directeur|parler a quelqu|parler à quelqu/i.test(text);
}

async function getLastMessageBeforeCurrent(client, waId, currentWaMessageId) {
  if (!currentWaMessageId) {
    const r = await client.query(
      `SELECT role, created_at FROM messages WHERE wa_id=$1 ORDER BY created_at DESC, id DESC OFFSET 1 LIMIT 1`,
      [waId]
    );
    return r.rows[0] || null;
  }
  const r = await client.query(
    `SELECT role, created_at FROM messages
     WHERE wa_id=$1 AND (wa_message_id IS DISTINCT FROM $2)
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    [waId, currentWaMessageId]
  );
  return r.rows[0] || null;
}

export async function handleDirectorOutboundMessage({ to, jid = null, text, waMessageId, messageType = "text" }) {
  console.log("[directeur] message envoyé depuis le téléphone du Centre");
  await withClient(async (client) => {
    const waId = await resolveWaId(client, to, jid);
    if (!waId) return;
    await ensureContact(client, waId, "", false, jid);
    const inserted = await recordMessage(client, {
      waId,
      direction: "out",
      role: "director",
      content: text || "[Message du directeur]",
      waMessageId,
      messageType,
    });
    if (inserted !== false) {
      await pauseForDirector(client, waId, "director_manual_reply");
    }
  });
}

export async function handleInboundMessage({ from, jid = null, name, text, waMessageId, messageType = "text", isMissedCall = false }) {
  let emergency = null;
  let wakeIn = null;
  await withClient(async (client) => {
    const waId = await resolveWaId(client, from, jid);
    if (!waId) return;
    // Message venant du numéro du directeur lui-même
    const director = isDirectorNumber(waId);
    await ensureContact(client, waId, name, director, jid);
    const conv = await getConversation(client, waId);

    if (director) {
      console.log("[silence] message venant d'un numéro de DIRECTOR_NUMBERS", waId);
      await recordMessage(client, {
        waId,
        direction: "in",
        role: "director",
        content: text || "[Message directeur]",
        waMessageId,
        messageType,
      });
      await pauseForDirector(client, waId, "director_number_message");
      return;
    }

    const inserted = await recordMessage(client, {
      waId,
      direction: "in",
      role: "user",
      content: text || `[${messageType}]`,
      waMessageId,
      messageType,
    });
    if (inserted === false) return;

    await client.query(
      `UPDATE conversations SET last_user_message_at=NOW(), last_incoming_at=NOW(), updated_at=NOW(), last_seen_message_id=$2 WHERE wa_id=$1`,
      [waId, waMessageId]
    );

    // Urgence vitale : passe avant toutes les règles de silence
    if (isEmergency(text)) {
      await clearPendingReply(client, waId);
      await setPendingReply(client, waId, "emergency", new Date().toISOString());
      emergency = { waId, name: name || waId, text };
      return;
    }

    // Silence demandé avec « / » : l'IA lit mais ne répond pas (sauf urgence vitale)
    const presence = await getKV("presence").catch(() => null); // "present" | "absent" | null
    if (presence === "present" || (await isSilenced(waId)) || (await isBlocked(waId, name))) {
      await clearPendingReply(client, waId);
      console.log("[silence] commande / active", waId);
      return;
    }

    const prev = await getLastMessageBeforeCurrent(client, waId, waMessageId);
    const isBurst = prev?.role === "user";

    const used = await repliesToday(client, waId);

    // Appel manqué : un seul message par jour, même après 30 appels
    if (isMissedCall) {
      // Pas de « j'ai vu votre appel » si l'IA a déjà écrit, ou si le directeur a déjà échangé avec cette personne aujourd'hui
      if (used > 0 || (await directorRepliedToday(client, waId))) return;
      await clearPendingReply(client, waId);
      await setPendingReply(client, waId, "missed_call", new Date().toISOString());
      wakeIn = 0;
      return;
    }

    const directorToday = await directorRepliedToday(client, waId);

    if (directorToday) {
      // Le directeur a déjà traité cette personne aujourd'hui : l'IA reste discrète.
      if (isBurst) {
        await clearPendingReply(client, waId);
        await setPendingReply(client, waId, "burst", new Date().toISOString());
        return;
      }
      const contactRes = await client.query(`SELECT name FROM contacts WHERE wa_id=$1`, [waId]);
      const contactName = contactRes.rows[0]?.name || name || "";
      const history = await getHistory(client, waId, 12);
      const decision = await decideAutoReply({ contactName, messages: history, lastUserText: text || "" });
      await clearPendingReply(client, waId);
      if (!decision.reply) console.log("[silence] directeur actif aujourd'hui, message sans question", waId);
      if (decision.reply) {
        await setPendingReply(client, waId, "selective", new Date().toISOString());
      }
      return;
    }

    // Nouveau jour sans réponse du directeur : la conversation redevient normale.
    await resetPausedForNewDay(client, waId, conv);

    if (used > 0) {
      // Conversation lancée : réponse presque instantanée
      await clearPendingReply(client, waId);
      await setPendingReply(client, waId, "conversation", new Date(Date.now() + CONVERSATION_DELAY_MS).toISOString());
      wakeIn = CONVERSATION_DELAY_MS;
    } else if (isBurst) {
      await clearPendingReply(client, waId);
      await setPendingReply(client, waId, "burst", new Date().toISOString());
      wakeIn = 0;
    } else {
      if (presence === "absent") {
        // Directeur absent : réponse immédiate à tout le monde
        await setPendingReply(client, waId, "single_message", new Date().toISOString());
        wakeIn = 0;
      } else {
        const due = new Date(Date.now() + REPLY_DELAY_MS).toISOString();
        await setPendingReply(client, waId, "single_message", due);
      }
    }
  });

  // Ne pas attendre le prochain passage du planificateur
  if (wakeIn !== null) {
    setTimeout(() => processDueReplies({ limit: 20 }).catch((e) => console.error("envoi rapide", e?.message || e)), wakeIn + 200);
  }

  if (emergency && isReady()) {
    await processDueReplies({ limit: 20 });
    const directors = (process.env.DIRECTOR_NUMBERS || "").split(",").map(normalizeWaId).filter(Boolean);
    for (const d of directors) {
      try {
        await sendTextImpl(d, `URGENT : ${emergency.name} (+${emergency.waId}) a écrit : « ${sanitizeText(emergency.text).slice(0, 500)} »`);
      } catch (e) {
        console.error("alerte directeur impossible", e?.message || e);
      }
    }
  }
}

const inFlight = new Set();

export async function processDueReplies({ limit = 10 } = {}) {
  if (!isReady()) return { checked: 0, sent: 0 };
  // Hors des heures de travail : seules les urgences reçoivent une réponse ; le reste attend 7h
  const onlyEmergency = isActiveNow() ? "" : "AND reason = 'emergency'";
  const due = await query(
    `SELECT wa_id FROM pending_replies WHERE due_at <= $1 ${onlyEmergency} ORDER BY due_at ASC LIMIT $2`,
    [new Date().toISOString(), limit]
  );

  let sent = 0;
  for (const row of due.rows) {
    if (inFlight.has(row.wa_id)) continue;
    inFlight.add(row.wa_id);
    try {
      if (await processOneDue(row.wa_id)) sent += 1;
    } catch (err) {
      console.error("processDueReplies error", row.wa_id, err?.message || err);
    } finally {
      inFlight.delete(row.wa_id);
    }
    // Un message arrivé pendant la rédaction est traité sans attendre
    const again = await query(`SELECT due_at FROM pending_replies WHERE wa_id=$1`, [row.wa_id]);
    if (again.rows[0]) {
      const ms = new Date(again.rows[0].due_at).getTime() - Date.now();
      if (ms < 5000) setTimeout(() => processDueReplies({ limit: 20 }).catch(() => {}), Math.max(ms, 0) + 1000);
    }
  }
  return { checked: due.rowCount, sent };
}

async function processOneDue(waId) {
  return withClient(async (client) => {
    // Réservation atomique : une seule exécution peut prendre cette réponse
    const claim = await client.query(
      `DELETE FROM pending_replies WHERE wa_id=$1 AND due_at <= $2 RETURNING *`,
      [waId, new Date().toISOString()]
    );
    const pending = claim.rows[0];
    if (!pending) return false;
    await client.query(`UPDATE conversations SET pending_due_at=NULL, pending_reason=NULL WHERE wa_id=$1`, [waId]);
    try {
      return await answer(client, waId, pending);
    } catch (err) {
      // Échec d'envoi : nouvel essai dans 1 min, sans écraser une attente plus récente
      await client.query(
        `INSERT INTO pending_replies (wa_id, due_at, reason) VALUES ($1, $2, $3) ON CONFLICT (wa_id) DO NOTHING`,
        [waId, new Date(Date.now() + 60000).toISOString(), pending.reason]
      );
      throw err;
    }
  });
}

async function answer(client, waId, pending) {
  const convRes = await client.query(`SELECT * FROM conversations WHERE wa_id=$1`, [waId]);
  const conv = convRes.rows[0];
  if (!conv) return false;

  const newestUser = await client.query(
    `SELECT created_at, content FROM messages WHERE wa_id=$1 AND role='user' ORDER BY created_at DESC, id DESC LIMIT 1`,
    [waId]
  );
  const newest = newestUser.rows[0];
  if (!newest) return false;
  // Trop ancien (panne prolongée) : on ne répond pas des heures plus tard
  if (pending.reason !== "emergency" && Date.now() - new Date(newest.created_at).getTime() > 10 * 3600 * 1000) return false;

  const emergency = pending.reason === "emergency";

  const directorWrote = async () => {
    const r = await client.query(
      `SELECT 1 FROM messages WHERE wa_id=$1 AND role='director' AND created_at >= $2 LIMIT 1`,
      [waId, newest.created_at]
    );
    return r.rowCount > 0;
  };
  if (!emergency && (await directorWrote())) {
    console.log("[silence] le directeur a répondu", waId);
    return false;
  }
  if (!emergency) await maybeResumeConversation(client, waId);

  // Limite par personne, remise à zéro à 00h (urgences exemptées)
  const used = await repliesToday(client, waId);
  if (!emergency && used >= maxReplies()) {
    console.log("[silence] limite du jour atteinte", waId);
    return false;
  }

  let aiText = EMERGENCY_REPLY;
  if (!emergency) {
    const contactRes = await client.query(`SELECT name FROM contacts WHERE wa_id=$1`, [waId]);
    const contactName = contactRes.rows[0]?.name || "";
    const history = await getHistory(client, waId, 16);
    if (history.length === 0) return false;
    const lastUserText = newest.content || "";
    const contextNote = detectContextNote(lastUserText, {
      missedCall: pending.reason === "missed_call",
      askedDirector: asksDirector(lastUserText),
      angry: looksAngry(lastUserText),
    });
    const contactJid = await client.query(`SELECT jid FROM contacts WHERE wa_id=$1`, [waId]);
    Promise.resolve(showTyping(contactJid.rows[0]?.jid || waId)).catch(() => {});
    const first = used === 0;
    const missedCall = pending.reason === "missed_call";
    if (/^\[(Message vocal|Vidéo) trop long\]/.test(lastUserText)) {
      const notice = "J'ai bien noté votre message pour le directeur, mais il est trop long pour que je le comprenne. Si vous voulez une réponse maintenant, écrivez-moi ou envoyez un vocal plus court (3 minutes au maximum).";
      aiText = first ? `${introMessage(contactName, false)}\n\n${notice}` : notice;
    } else if (first && (missedCall || ONLY_GREETING.test(lastUserText))) {
      aiText = introMessage(contactName, missedCall);
    } else {
      const answerText = await generateReply({
        contactName,
        messages: history,
        contextNote: `${contextNote} ${first ? "Tu viens de te présenter et de saluer : réponds seulement à la question." : "Conversation en cours : ne salue pas et ne te présente pas à nouveau."}`,
      });
      aiText = first ? `${introMessage(contactName, false)}\n\n${answerText}` : answerText;
    }

    // Dernière vérification : le directeur ou la personne a-t-il écrit entre-temps ?
    if (await directorWrote()) return false;
    const newer = await client.query(`SELECT 1 FROM pending_replies WHERE wa_id=$1`, [waId]);
    if (newer.rowCount > 0) return false;
  }

  if (!emergency && used === maxReplies() - 1) {
    aiText += `\n\n${FAREWELL}`;
  }

  const contact = await client.query(`SELECT jid FROM contacts WHERE wa_id=$1`, [waId]);
  const result = await sendTextImpl(contact.rows[0]?.jid || waId, aiText);
  await recordMessage(client, {
    waId,
    direction: "out",
    role: "assistant",
    content: aiText,
    waMessageId: result?.key?.id || null,
    messageType: "text",
  });
  await client.query(`UPDATE conversations SET last_ai_reply_at=NOW(), updated_at=NOW() WHERE wa_id=$1`, [waId]);
  return true;
}

export function startScheduler() {
  const enabled = process.env.DISABLE_SCHEDULER !== "1";
  if (!enabled) return;
  const tick = async () => {
    const now = Date.now();
    if (now < nextDueAt && now - lastScan < SAFETY_SCAN_MS) return;
    if (!isReady()) return;
    try {
      lastScan = now;
      nextDueAt = Infinity;
      await processDueReplies({ limit: 20 });
      const r = await query(`SELECT due_at FROM pending_replies ORDER BY due_at ASC LIMIT 1`);
      if (r.rows[0]) nextDueAt = Math.min(nextDueAt, new Date(r.rows[0].due_at).getTime());
    } catch (e) {
      nextDueAt = 0;
      console.error("scheduler tick error", e?.message || e);
    }
  };
  setInterval(tick, 15000);
  setTimeout(tick, 5000);
}

export { REPLY_DELAY_MS, INACTIVITY_RESUME_MS };
