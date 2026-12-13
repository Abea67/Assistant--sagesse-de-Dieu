import { query, withClient } from "./db.js";
import { generateReply, decideAutoReply } from "./ai.js";

const REPLY_DELAY_MS = Math.max(5000, Number(process.env.REPLY_DELAY_MS || 60000));
const INACTIVITY_RESUME_MS = Math.max(60000, Number(process.env.DIRECTOR_INACTIVITY_RESUME_MS || 30 * 60 * 1000));
const TIMEZONE = process.env.TIMEZONE || process.env.TZ_NAME || "Africa/Abidjan";

function localDateKey(d) {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit",
    }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

function sameLocalDay(a, b) {
  return localDateKey(a) === localDateKey(b);
}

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

async function ensureContact(client, waId, name, isDirector = false) {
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
    `SELECT role, direction, created_at FROM messages WHERE wa_id = $1 ORDER BY created_at DESC LIMIT 1`,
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

async function setPendingReply(client, waId, reason, dueAtIso) {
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
    `SELECT role, content FROM messages WHERE wa_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [waId, limit]
  );
  return r.rows.reverse().map((m) => ({
    role: m.role === "assistant" || m.role === "director" ? "assistant" : "user",
    content: m.content,
  }));
}

async function latestDirectorMessageAt(client, waId) {
  const r = await client.query(
    `SELECT created_at FROM messages WHERE wa_id=$1 AND role='director' ORDER BY created_at DESC LIMIT 1`,
    [waId]
  );
  return r.rows[0]?.created_at || null;
}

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
      `SELECT role, created_at FROM messages WHERE wa_id=$1 ORDER BY created_at DESC OFFSET 1 LIMIT 1`,
      [waId]
    );
    return r.rows[0] || null;
  }
  const r = await client.query(
    `SELECT role, created_at FROM messages
     WHERE wa_id=$1 AND (wa_message_id IS DISTINCT FROM $2)
     ORDER BY created_at DESC LIMIT 1`,
    [waId, currentWaMessageId]
  );
  return r.rows[0] || null;
}

export async function handleDirectorOutboundMessage({ to, text, waMessageId, messageType = "text" }) {
  const waId = normalizeWaId(to);
  if (!waId) return;
  await withClient(async (client) => {
    await ensureContact(client, waId, "", false);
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

export async function handleInboundMessage({ from, name, text, waMessageId, messageType = "text", isMissedCall = false }) {
  const waId = normalizeWaId(from);
  if (!waId) return;

  // If this is actually the director's own number texting in
  const director = isDirectorNumber(waId);

  await withClient(async (client) => {
    await ensureContact(client, waId, name, director);
    const conv = await getConversation(client, waId);

    if (director) {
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

    const prev = await getLastMessageBeforeCurrent(client, waId, waMessageId);
    const isBurst = prev?.role === "user";

    if (isMissedCall) {
      await clearPendingReply(client, waId);
      await setPendingReply(client, waId, "missed_call", new Date().toISOString());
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
      if (decision.reply) {
        await setPendingReply(client, waId, "selective", new Date().toISOString());
      }
      return;
    }

    // Nouveau jour sans réponse du directeur : la conversation redevient normale.
    await resetPausedForNewDay(client, waId, conv);

    if (isBurst) {
      await clearPendingReply(client, waId);
      await setPendingReply(client, waId, "burst", new Date().toISOString());
    } else {
      const due = new Date(Date.now() + REPLY_DELAY_MS).toISOString();
      await setPendingReply(client, waId, "single_message", due);
    }
  });
}

export async function processDueReplies({ limit = 10 } = {}) {
  const due = await query(
    `SELECT p.wa_id, p.reason, p.due_at
     FROM pending_replies p
     JOIN conversations conv ON conv.wa_id = p.wa_id
     WHERE p.due_at <= NOW()
     ORDER BY p.due_at ASC
     LIMIT $1`,
    [limit]
  );

  let sent = 0;
  for (const row of due.rows) {
    try {
      const did = await processOneDue(row.wa_id);
      if (did) sent += 1;
    } catch (err) {
      console.error("processDueReplies error", row.wa_id, err?.message || err);
    }
  }
  return { checked: due.rowCount, sent };
}

async function processOneDue(waId) {
  return withClient(async (client) => {
    const convRes = await client.query(`SELECT * FROM conversations WHERE wa_id=$1 FOR UPDATE`, [waId]);
    const conv = convRes.rows[0];
    if (!conv) {
      await client.query(`DELETE FROM pending_replies WHERE wa_id=$1`, [waId]);
      return false;
    }

    const pRes = await client.query(`SELECT * FROM pending_replies WHERE wa_id=$1 FOR UPDATE`, [waId]);
    const pending = pRes.rows[0];
    if (!pending) return false;
    if (new Date(pending.due_at).getTime() > Date.now()) return false;

    if (conv.status === "ai_paused_for_director") {
      await maybeResumeConversation(client, waId);
    }

    const dirRes = await client.query(
      `SELECT created_at FROM messages WHERE wa_id=$1 AND role='director' ORDER BY created_at DESC LIMIT 1`,
      [waId]
    );
    const lastDirector = dirRes.rows[0]?.created_at ? new Date(dirRes.rows[0].created_at).getTime() : 0;
    const lastUser = conv.last_user_message_at ? new Date(conv.last_user_message_at).getTime() : 0;
    if (lastDirector && lastUser && lastDirector >= lastUser) {
      await clearPendingReply(client, waId);
      await client.query(`UPDATE conversations SET status='ai_paused_for_director', updated_at=NOW() WHERE wa_id=$1`, [waId]);
      return false;
    }

    const newestUser = await client.query(
      `SELECT created_at, content FROM messages WHERE wa_id=$1 AND role='user' ORDER BY created_at DESC LIMIT 1`,
      [waId]
    );
    const newest = newestUser.rows[0];
    if (!newest) {
      await clearPendingReply(client, waId);
      return false;
    }

    if (pending.reason === "single_message") {
      const age = Date.now() - new Date(newest.created_at).getTime();
      if (age < REPLY_DELAY_MS - 1000) {
        const due = new Date(new Date(newest.created_at).getTime() + REPLY_DELAY_MS).toISOString();
        await setPendingReply(client, waId, "single_message", due);
        return false;
      }
    }

    const contactRes = await client.query(`SELECT name FROM contacts WHERE wa_id=$1`, [waId]);
    const contactName = contactRes.rows[0]?.name || "";
    const history = await getHistory(client, waId, 16);
    const lastUserText = [...history].reverse().find((m) => m.role === "user")?.content || newest.content || "";
    const contextNote = detectContextNote(lastUserText, {
      missedCall: pending.reason === "missed_call" || /appel whatsapp manqué/i.test(lastUserText),
      askedDirector: asksDirector(lastUserText),
      angry: looksAngry(lastUserText),
    });

    if (history.length === 0) {
      await clearPendingReply(client, waId);
      return false;
    }

    const aiText = await generateReply({ contactName, messages: history, contextNote });

    // final director check before send
    const dirCheck = await client.query(
      `SELECT 1 FROM messages WHERE wa_id=$1 AND role='director' AND created_at >= $2 LIMIT 1`,
      [waId, conv.last_user_message_at || new Date(Date.now() - REPLY_DELAY_MS).toISOString()]
    );
    if (dirCheck.rowCount > 0) {
      await clearPendingReply(client, waId);
      await client.query(`UPDATE conversations SET status='ai_paused_for_director', updated_at=NOW() WHERE wa_id=$1`, [waId]);
      return false;
    }

    await sendTextImpl(waId, aiText);
    await recordMessage(client, {
      waId,
      direction: "out",
      role: "assistant",
      content: aiText,
      waMessageId: null,
      messageType: "text",
    });
    await client.query(`UPDATE conversations SET last_ai_reply_at=NOW(), updated_at=NOW() WHERE wa_id=$1`, [waId]);
    await clearPendingReply(client, waId);
    return true;
  });
}

export function startScheduler() {
  const enabled = process.env.DISABLE_SCHEDULER !== "1";
  if (!enabled) return;
  const tick = async () => {
    try {
      await processDueReplies({ limit: 20 });
    } catch (e) {
      console.error("scheduler tick error", e?.message || e);
    }
  };
  setInterval(tick, 15000);
  setTimeout(tick, 5000);
}

export { REPLY_DELAY_MS, INACTIVITY_RESUME_MS };
