
import express from "express";
import { initDb, getDbMode, pingDb, closeDb } from "./db.js";
import {
  processDueReplies,
  startScheduler,
  setSendTextImplementation,
  setReadyCheck,
  REPLY_DELAY_MS
} from "./logic.js";
import {
  startWhatsApp,
  getWaStatus,
  sendWaText,
  isWaReady,
  shutdownWhatsApp,
  webhookRouter
} from "./wa-cloud.js";
import { getPresence } from "./logic.js";
import { getNotes, getExtraInstructions, setExtraInstructions, INSTRUCTIONS_MAX_LEN } from "./settings.js";
import {
  startKeepAlive,
  stopKeepAlive,
  getKeepAliveStatus
} from "./keepalive.js";

const app = express();
app.use(express.json({
  limit: "2mb",
  verify: (req, _res, buf) => { req.rawBody = buf; }
}));
app.use(webhookRouter);

const PORT = Number(process.env.PORT || 10000);
const ADMIN_SECRET = process.env.ADMIN_SECRET || process.env.TICK_SECRET || "";
const STARTED_AT = Date.now();

let httpServer = null;

function checkSecret(req, res) {
  if (!ADMIN_SECRET) {
    res.status(503).send("Définissez ADMIN_SECRET dans les variables d'environnement.");
    return false;
  }

  const provided =
    req.query.secret ||
    req.headers["x-admin-secret"] ||
    req.headers["x-tick-secret"];

  if (provided !== ADMIN_SECRET) {
    res.status(403).send(`<!doctype html>
<html><body style="font-family:sans-serif;padding:20px">
<h3>Accès protégé</h3>
<p>Accès non autorisé.</p>
</body></html>`);
    return false;
  }

  return true;
}

const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// =====================================================
// ACCUEIL
// =====================================================

app.get("/", async (req, res) => {
  if (!checkSecret(req, res)) return;

  const s = getWaStatus();

  const secret = req.query.secret
    ? `?secret=${encodeURIComponent(req.query.secret)}`
    : "";

  const secretVal = encodeURIComponent(req.query.secret || "");

  const meLine = s.me
    ? `<p>ID du numéro WhatsApp: <b>${esc(s.me.id)}</b></p>`
    : "";

  res.type("html").send(`<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Assistant Sagesse de Dieu</title>
<style>
body{
  font-family:sans-serif;
  padding:20px;
  max-width:720px;
  margin:auto;
  line-height:1.5
}
.card{
  border:1px solid #ddd;
  border-radius:10px;
  padding:16px;
  margin:12px 0
}
.ok{color:#0a7a2f;font-weight:bold}
.warn{color:#b35a00;font-weight:bold}
a.btn,button.btn{
  display:inline-block;
  background:#1f6feb;
  color:#fff;
  padding:10px 14px;
  border-radius:8px;
  text-decoration:none;
  margin:4px 0;
  font-size:15px
}
code{
  background:#f6f6f6;
  padding:2px 5px;
  border-radius:4px
}
</style>
</head>
<body>

<h2>Assistant WhatsApp IA — Centre Guérison La Sagesse de Dieu</h2>

<div class="card">
<p>Statut WhatsApp (Meta):
<span class="${s.status === "open" ? "ok" : "warn"}">
${esc(s.status)}
</span></p>

${meLine}

<p>Base de données: <b>${esc(getDbMode())}</b></p>

<p>Keep-alive:
<b>${getKeepAliveStatus().enabled
    ? `actif (${getKeepAliveStatus().intervalMs / 1000}s)`
    : "inactif"}</b>
</p>

<p>Délai réponse (1 message):
<b>${REPLY_DELAY_MS / 1000}s</b>
</p>

<p>
${s.status === "open"
    ? "✅ WhatsApp Cloud API configurée. L'assistant répond automatiquement."
    : "⚠️ Cloud API non configurée : ajoutez WHATSAPP_TOKEN et WHATSAPP_PHONE_NUMBER_ID sur Render."}
</p>

<p>Mode: <b>${esc({ normal: "NORMAL (attente 5 min)", absent: "ABSENT (réponse immédiate)", present: "PRÉSENT (l'IA se tait)" }[await getPresence()] || "NORMAL")}</b></p>

<p>Dernier message reçu de Meta:
<b>${esc(s.lastWebhookAt || "aucun pour l'instant")}</b></p>

${s.lastSendError ? `<p class="warn">Dernière erreur d'envoi: ${esc(s.lastSendError.message)}</p>` : ""}

<p>
<a class="btn" href="/instructions${secret}">Modifier les instructions de l'IA</a>
</p>
</div>

<div class="card">
<p><b>Règles actives</b></p>
<ul>
<li>1 message reçu → réponse après ${Math.round(REPLY_DELAY_MS / 60000)} min si personne n'a répondu</li>
<li>2 messages d'affilée → réponse immédiate</li>
<li>Directeur a déjà répondu aujourd'hui → l'IA lit et ne répond que si elle comprend ET que la personne attend une réponse immédiate ; sinon elle reste silencieuse, sauf au 2e message de suite</li>
<li>Salutations adaptées à l'heure (matin / après-midi / soir)</li>
<li>Réponses naturelles et professionnelles (sans conseil médical/traitement/guérison)</li>
</ul>
</div>

</body>
</html>`);
});

// =====================================================
// PING
// =====================================================

app.get("/ping", (_req, res) => {
  res.type("text/plain").send("pong");
});

// =====================================================
// HEALTH
// =====================================================

app.get("/health", async (_req, res) => {
  const mem = process.memoryUsage();
  const dbOk = await pingDb();

  res.status(dbOk ? 200 : 503).json({
    ok: dbOk,
    service: "assistant-sagesse-de-dieu",
    wa: { status: getWaStatus().status },
    db: getDbMode(),
    dbOk,
    uptimeSeconds: Math.round((Date.now() - STARTED_AT) / 1000),
    memoryMb: Math.round(mem.rss / 1048576),
    ts: new Date().toISOString()
  });
});

// =====================================================
// TICK
// =====================================================

app.all("/tick", async (req, res) => {
  const secret = process.env.TICK_SECRET || process.env.ADMIN_SECRET;

  if (!secret) {
    return res.status(503).json({
      ok: false,
      error: "TICK_SECRET manquant"
    });
  }

  const provided =
    req.query.secret ||
    req.headers["x-tick-secret"] ||
    req.headers["x-admin-secret"];

  if (provided !== secret) {
    return res.status(403).json({
      ok: false,
      error: "forbidden"
    });
  }

  try {
    const result = await processDueReplies({ limit: 20 });

    res.json({
      ok: true,
      ...result,
      delayMs: REPLY_DELAY_MS,
      wa: getWaStatus().status,
      ts: new Date().toISOString()
    });
  } catch (err) {
    console.error("tick error", err?.message || err);

    res.status(500).json({
      ok: false,
      error: "tick_failed"
    });
  }
});

// =====================================================
// PAGE « INSTRUCTIONS » : boîte pour modifier les mots / infos de l'IA
// =====================================================

function instructionsPage(text, secret, msg = "", notes = []) {
  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Instructions de l'assistant</title>
<style>
body{font-family:sans-serif;padding:16px;max-width:720px;margin:auto;line-height:1.5}
textarea{width:100%;min-height:340px;padding:12px;font-size:16px;border:1px solid #bbb;border-radius:10px;box-sizing:border-box}
button{background:#1f6feb;color:#fff;border:0;padding:12px 18px;border-radius:8px;font-size:16px;margin-top:10px}
.ok{background:#e6f6ea;color:#0a7a2f;padding:10px;border-radius:8px}
small{color:#555}
</style></head><body>
<h2>Instructions de l'assistant</h2>
${msg ? `<p class="ok">${esc(msg)}</p>` : ""}
<p>Écrivez ici ce que l'IA doit savoir ou dire : mots à utiliser ou à éviter, horaires, adresse, façon de saluer, etc. C'est pris en compte dès la prochaine réponse, sans redéployer.</p>
<form method="POST" action="/instructions?secret=${encodeURIComponent(secret)}">
<textarea name="text" maxlength="${INSTRUCTIONS_MAX_LEN}" placeholder="Exemples :&#10;- Dis toujours « Paix du Seigneur » pour saluer.&#10;- Ne dis plus « le Centre », dis « notre maison de prière ».&#10;- Le Centre reçoit du lundi au vendredi, de 9h à 17h.">${esc(text)}</textarea>
<br><button type="submit">Enregistrer</button>
</form>
${notes.length ? `<h3>Mises à jour reçues par WhatsApp</h3><ol>${notes.map((n) => `<li>${esc(n.text)}</li>`).join("")}</ol>` : ""}
<p><small>Les règles de sécurité (pas de conseil médical, urgences) restent toujours actives.</small></p>
<p><a href="/?secret=${encodeURIComponent(secret)}">← Accueil</a></p>
</body></html>`;
}

app.get("/instructions", async (req, res) => {
  if (!checkSecret(req, res)) return;
  res.type("html").send(instructionsPage(await getExtraInstructions(), String(req.query.secret || ""), "", await getNotes()));
});

app.post("/instructions", express.urlencoded({ extended: false, limit: "100kb" }), async (req, res) => {
  if (!checkSecret(req, res)) return;
  try {
    const saved = await setExtraInstructions(req.body?.text);
    res.type("html").send(instructionsPage(saved, String(req.query.secret || ""), "✅ Enregistré. L'IA utilisera ces instructions dès maintenant.", await getNotes()));
  } catch (e) {
    res.status(500).send("Erreur d'enregistrement : " + esc(e?.message || e));
  }
});

// =====================================================
// INITIALISATION DB
// =====================================================

app.post("/admin/init-db", async (req, res) => {
  if (!checkSecret(req, res)) return;

  try {
    await initDb();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({
      ok: false,
      error: e?.message || String(e)
    });
  }
});

// =====================================================
// TRAITEMENT ADMIN
// =====================================================

app.post("/admin/process", async (req, res) => {
  if (!checkSecret(req, res)) return;

  try {
    const result = await processDueReplies({ limit: 50 });
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(500).json({
      ok: false,
      error: e?.message || String(e)
    });
  }
});

// =====================================================
// ERREURS
// =====================================================

app.use((err, _req, res, _next) => {
  console.error("unhandled error", err);
  res.status(500).json({ ok: false });
});

// =====================================================
// DEMARRAGE
// =====================================================

async function main() {
  try {
    await initDb();
  } catch (e) {
    console.error("DB init error:", e?.message || e);
  }

  setSendTextImplementation(sendWaText);
  setReadyCheck(isWaReady);

  httpServer = app.listen(PORT, "0.0.0.0", () => {
    console.log(`assistant-sagesse-de-dieu listening on ${PORT}`);
    console.log(`reply delay: ${REPLY_DELAY_MS}ms`);
    console.log(`DB mode: ${getDbMode()}`);
    startKeepAlive();
  });

  startScheduler();

  try {
    await startWhatsApp();
  } catch (e) {
    console.error("WhatsApp start error", e?.message || e);
  }
}

// =====================================================
// ARRET PROPRE
// =====================================================

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;

  shuttingDown = true;

  console.log(`[shutdown] signal=${signal}, arrêt propre...`);

  const forced = setTimeout(() => {
    console.error("[shutdown] délai dépassé, sortie forcée");
    process.exit(1);
  }, 15000);

  forced.unref();

  stopKeepAlive();

  try {
    await shutdownWhatsApp();
  } catch (e) {
    console.error("WA shutdown error", e?.message || e);
  }

  await new Promise((resolve) => {
    if (!httpServer) return resolve();
    httpServer.close(() => resolve());
  });

  try {
    await closeDb();
  } catch (e) {
    console.error("DB close error", e?.message || e);
  }

  clearTimeout(forced);

  console.log("[shutdown] terminé");
  process.exit(0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

process.on("unhandledRejection", (reason) => {
  console.error("unhandledRejection", reason?.message || reason);
});

process.on("uncaughtException", (err) => {
  console.error("uncaughtException", err?.stack || err);
});

main().catch((err) => {
  console.error("fatal startup error", err);
  process.exit(1);
});
