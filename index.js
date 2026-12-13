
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
  getQrDataUrl,
  sendWaText,
  isWaReady,
  requestPairingCode,
  shutdownWhatsApp,
  logoutWhatsApp,
  reconnectWhatsApp
} from "./wa-baileys.js";
import {
  startKeepAlive,
  stopKeepAlive,
  getKeepAliveStatus
} from "./keepalive.js";

const app = express();
app.use(express.json({ limit: "1mb" }));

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

app.get("/", (req, res) => {
  if (!checkSecret(req, res)) return;

  const s = getWaStatus();

  const secret = req.query.secret
    ? `?secret=${encodeURIComponent(req.query.secret)}`
    : "";

  const secretVal = encodeURIComponent(req.query.secret || "");

  const meLine = s.me
    ? `<p>Compte connecté: <b>${esc(s.me.id || s.me.name)}</b></p>`
    : "";

  const disconnectBtn =
    s.status === "open" || s.hasQr
      ? `<form method="POST" action="/logout?secret=${secretVal}"
          style="display:inline"
          onsubmit="return confirm('Déconnecter le WhatsApp du Centre ?')">
          <button class="btn"
          style="background:#b22222;border:0;cursor:pointer">
          Déconnecter le WhatsApp
          </button>
        </form>`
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
<p>Statut WhatsApp:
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
    ? "✅ Connecté. L'assistant répond automatiquement."
    : "📱 Connecte le WhatsApp du Centre en scannant le QR code."}
</p>

<p>
<a class="btn" href="/qr${secret}">
Ouvrir la page de connexion QR
</a>
</p>

<p>
<form method="POST" action="/reconnect?secret=${secretVal}"
style="display:inline">
<button class="btn" style="border:0;cursor:pointer">
Reconnecter
</button>
</form>
${disconnectBtn}
</p>
</div>

<div class="card">
<p><b>Règles actives</b></p>
<ul>
<li>1 message reçu → réponse après 60s (si le directeur n'a pas répondu aujourd'hui)</li>
<li>2 messages d'affilée → réponse immédiate</li>
<li>Directeur a déjà répondu aujourd'hui → l'IA lit et ne répond que si elle comprend ET que la personne attend une réponse immédiate ; sinon elle reste silencieuse, sauf au 2e message de suite</li>
<li>Salutations adaptées à l'heure (matin / après-midi / soir)</li>
<li>Appel manqué → réponse immédiate</li>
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
// PAGE QR WHATSAPP
// =====================================================

app.get(["/qr", "/connect", "/connexion"], async (req, res) => {
  if (!checkSecret(req, res)) return;

  const status = getWaStatus();
  const dataUrl = await getQrDataUrl();

  const secret = req.query.secret
    ? `?secret=${encodeURIComponent(req.query.secret)}`
    : "";

  const secretVal = encodeURIComponent(req.query.secret || "");

  // QR PAS ENCORE DISPONIBLE
  if (!dataUrl) {
    return res.status(200).send(`<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="10">
<title>Guérison la sagesse de Dieu</title>
<style>
*{box-sizing:border-box}
body{
  font-family:Arial,sans-serif;
  margin:0;
  padding:24px 16px;
  text-align:center;
  background:#fff;
  color:#111
}
h1{
  font-size:clamp(28px,7vw,42px);
  font-weight:900;
  line-height:1.2;
  margin:15px auto 25px
}
.wait{
  padding:30px 15px;
  border:2px dashed #aaa;
  border-radius:14px;
  margin:20px auto;
  max-width:360px;
  font-size:18px;
  font-weight:bold
}
h2{
  font-size:clamp(30px,8vw,44px);
  font-weight:900;
  margin:30px auto 20px
}
.note{
  font-size:15px;
  color:#555;
  line-height:1.5
}
.links{
  margin:25px auto;
  padding:14px;
  border:1px solid #ddd;
  border-radius:12px
}
a{
  color:#075fc5;
  font-weight:bold;
  text-decoration:none;
  font-size:16px
}
</style>
</head>
<body>

<h1>Guérison la sagesse de Dieu</h1>

<div class="wait">
⏳ QR pas encore prêt.<br>
La page se rafraîchit automatiquement.
</div>

<p class="note">
Statut : <b>${esc(status.status)}</b>
</p>

<p class="note">
${status.status === "open"
    ? "✅ WhatsApp connecté. L'assistant IA est actif."
    : "Attends la génération du QR code pour connecter le WhatsApp du Centre."}
</p>

<h2>Phytothérapie</h2>

<div class="links">
<a href="/qr${secret}">Rafraîchir</a>
&nbsp; · &nbsp;
<a href="/${secret}">Accueil</a>
</div>

</body>
</html>`);
  }

  // QR DISPONIBLE
  res.status(200).send(`<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="20">
<title>Guérison la sagesse de Dieu</title>

<style>
*{box-sizing:border-box}

body{
  font-family:Arial,sans-serif;
  margin:0;
  padding:24px 16px;
  text-align:center;
  background:#fff;
  color:#111
}

h1{
  font-size:clamp(28px,7vw,42px);
  font-weight:900;
  line-height:1.2;
  margin:15px auto 25px
}

img{
  display:block;
  width:min(88vw,360px);
  height:auto;
  margin:0 auto;
  padding:12px;
  background:white;
  border:2px solid #222;
  border-radius:14px
}

.status{
  font-size:20px;
  font-weight:bold;
  margin:20px 0
}

.note{
  font-size:15px;
  color:#555;
  line-height:1.5
}

h2{
  font-size:clamp(30px,8vw,44px);
  font-weight:900;
  margin:30px auto 20px
}

.links{
  margin:25px auto;
  padding:14px;
  border:1px solid #ddd;
  border-radius:12px
}

a{
  color:#075fc5;
  font-weight:bold;
  text-decoration:none;
  font-size:16px
}
</style>
</head>

<body>

<h1>Guérison la sagesse de Dieu</h1>

<img src="${dataUrl}" alt="QR WhatsApp du Centre">

<div class="status">
Statut : ${esc(status.status)}
</div>

<p class="note">
Sur le téléphone du Centre :
<br>
<b>WhatsApp → Appareils connectés → Connecter un appareil</b>
</p>

<p class="note">
La page se rafraîchit automatiquement.
Après le scan, l'assistant s'active automatiquement.
</p>

<h2>Phytothérapie</h2>

<div class="links">
<a href="/qr${secret}">Rafraîchir</a>
&nbsp; · &nbsp;
<a href="/${secret}">Accueil</a>
</div>

</body>
</html>`);
});

// =====================================================
// CODE DE JUMELAGE
// =====================================================

app.post("/pairing-code", express.urlencoded({ extended: false }), async (req, res) => {
  if (!checkSecret(req, res)) return;

  try {
    await requestPairingCode(req.body.phone || "");

    const secret = req.query.secret
      ? `?secret=${encodeURIComponent(req.query.secret)}`
      : "";

    res.redirect(`/qr${secret}`);
  } catch (e) {
    res.status(500).send(
      `Erreur: ${esc(e?.message || e)} <a href="javascript:history.back()">Retour</a>`
    );
  }
});

// =====================================================
// DECONNEXION
// =====================================================

app.post(["/logout", "/disconnect"], async (req, res) => {
  if (!checkSecret(req, res)) return;

  try {
    const wa = await logoutWhatsApp();

    const secret = req.query.secret
      ? `?secret=${encodeURIComponent(req.query.secret)}`
      : "";

    if (req.accepts("html")) {
      return res.redirect(303, `/qr${secret}`);
    }

    res.json({ ok: true, disconnected: true, wa });
  } catch (e) {
    res.status(500).json({
      ok: false,
      error: e?.message || String(e)
    });
  }
});

// =====================================================
// RECONNEXION
// =====================================================

app.post("/reconnect", async (req, res) => {
  if (!checkSecret(req, res)) return;

  try {
    const wa = await reconnectWhatsApp();

    const secret = req.query.secret
      ? `?secret=${encodeURIComponent(req.query.secret)}`
      : "";

    if (req.accepts("html")) {
      return res.redirect(303, `/qr${secret}`);
    }

    res.json({ ok: true, reconnecting: true, wa });
  } catch (e) {
    res.status(500).json({
      ok: false,
      error: e?.message || String(e)
    });
  }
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
